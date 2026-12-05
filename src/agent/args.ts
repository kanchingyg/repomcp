/** Flags that take a value. Everything else starting with "--" is a boolean. */
export const VALUE_FLAGS = new Set([
  "--base-url",
  "--surface",
  "--include",
  "--exclude",
  "--spec",
  "--path",
  "--for",
  "--name",
  "--max-chars",
  "--tools",
  "--max-tools",
  "--target",
  "--depth",
  "--budget",
  "--inspect-budget",
  "--port",
  "--host",
  "--token",
  "--url",
  "--allow-origin",
]);

export type ParsedArgs = {
  positionals: string[];
  flags: Map<string, string | true>;
};

export function parseArgs(argv: string[]): ParsedArgs {
  const positionals: string[] = [];
  const flags = new Map<string, string | true>();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--") && a.length > 2) {
      const eq = a.indexOf("=");
      if (eq > 0) {
        flags.set(a.slice(0, eq), a.slice(eq + 1));
      } else if (VALUE_FLAGS.has(a) && i + 1 < argv.length) {
        flags.set(a, argv[++i]);
      } else {
        flags.set(a, true);
      }
    } else {
      positionals.push(a);
    }
  }
  return { positionals, flags };
}

export function flagStr(p: ParsedArgs, name: string): string | undefined {
  const v = p.flags.get(name);
  return typeof v === "string" ? v : undefined;
}

export function flagBool(p: ParsedArgs, name: string): boolean {
  return p.flags.has(name);
}

export function flagList(p: ParsedArgs, name: string): string[] | undefined {
  const v = flagStr(p, name);
  return v?.split(",").map((x) => x.trim()).filter(Boolean);
}
