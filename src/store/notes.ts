import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { FileNote } from "../types.js";
import { hubDir, notesDirFor, sanitizeRelativePath } from "./paths.js";

export function listFileNotes(repoRoot: string, filePath: string): FileNote[] {
  const dir = notesDirFor(repoRoot, filePath);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .map((f) => { const n = JSON.parse(readFileSync(join(dir, f), "utf8")); if (n.agent === undefined) n.agent = null; return n as FileNote; })
    .sort((a, b) => a.createdAt - b.createdAt);
}

export function writeFileNote(repoRoot: string, note: FileNote): string {
  sanitizeRelativePath(note.filePath);
  const dir = notesDirFor(repoRoot, note.filePath);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `${note.createdAt}-${note.id}.json`);
  writeFileSync(path, JSON.stringify(note, null, 2) + "\n", "utf8");
  return path;
}

/** Every file note in the hub, across all files, oldest first. */
export function listAllFileNotes(repoRoot: string): FileNote[] {
  const root = join(hubDir(repoRoot), "notes");
  if (!existsSync(root)) return [];
  const out: FileNote[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, entry.name);
      if (entry.isDirectory()) walk(p);
      else if (entry.name.endsWith(".json")) {
        try {
          const n = JSON.parse(readFileSync(p, "utf8"));
          if (n.agent === undefined) n.agent = null;
          if (n && typeof n.filePath === "string") out.push(n as FileNote);
        } catch {
          // a corrupt note never breaks the whole search
        }
      }
    }
  };
  walk(root);
  return out.sort((a, b) => a.createdAt - b.createdAt);
}
