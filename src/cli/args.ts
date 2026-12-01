// Shared argv helpers for the CLI command modules.

export const args = process.argv.slice(2);
export const startDir = (): string => process.env.HUB_REPO_PATH || process.cwd();

/** Value after a flag (`--flag value` or `--flag=value`). */
export function flag(name: string): string | undefined {
  const eq = args.find((a) => a.startsWith(`${name}=`));
  if (eq) return eq.slice(name.length + 1);
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] && !args[i + 1].startsWith("--") ? args[i + 1] : undefined;
}

export function flags(name: string): string[] {
  const out: string[] = [];
  args.forEach((a, i) => {
    if (a === name && args[i + 1]) out.push(args[i + 1]);
    else if (a.startsWith(`${name}=`)) out.push(a.slice(name.length + 1));
  });
  return out;
}

/** A wrong invocation: exit code 2, message on stderr. */
export class UsageError extends Error {}

/** A command returns its exit code (default 0). */
export type Command = () => number | void | Promise<number | void>;
