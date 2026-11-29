import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { FileNote } from "../types.js";
import { hubDir, notesDirFor, sanitizeRelativePath } from "./paths.js";
import { readJsonDir, readJsonFile } from "./read.js";

export function normalizeNote(n: any): FileNote | null {
  if (typeof n.filePath !== "string" || typeof n.createdAt !== "number") return null;
  if (n.agent === undefined) n.agent = null;
  if (!n.anchor || typeof n.anchor !== "object") n.anchor = { path: n.filePath, commitHash: "unknown" };
  return n as FileNote;
}

export function listFileNotes(repoRoot: string, filePath: string): FileNote[] {
  return readJsonDir(notesDirFor(repoRoot, filePath), normalizeNote).sort((a, b) => a.createdAt - b.createdAt);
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
        const note = readJsonFile(p, normalizeNote);
        if (note) out.push(note);
      }
    }
  };
  walk(root);
  return out.sort((a, b) => a.createdAt - b.createdAt);
}
