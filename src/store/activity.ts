import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ActivityEvent } from "../types.js";
import { activityDir } from "./paths.js";
import { readJsonDir } from "./read.js";

function normalize(e: any): ActivityEvent | null {
  if (typeof e.createdAt !== "number") return null;
  if (e.agent === undefined) e.agent = null;
  if (!Array.isArray(e.files)) e.files = [];
  return e as ActivityEvent;
}

/** The newest `limit` events. Filenames start with the timestamp, so only those files are parsed. */
export function listActivity(repoRoot: string, limit = 25): ActivityEvent[] {
  return readJsonDir(activityDir(repoRoot), normalize, limit).sort((a, b) => b.createdAt - a.createdAt);
}

export function writeActivity(repoRoot: string, event: ActivityEvent): string {
  mkdirSync(activityDir(repoRoot), { recursive: true });
  // One file per event (named by timestamp+id) - concurrent writers from
  // different teammates never touch the same file, so git can never produce
  // a merge conflict here.
  const path = join(activityDir(repoRoot), `${event.createdAt}-${event.id}.json`);
  writeFileSync(path, JSON.stringify(event, null, 2) + "\n", "utf8");
  return path;
}
