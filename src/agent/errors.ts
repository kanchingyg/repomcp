/** Exit codes, stable and documented in the README. */
export const EXIT = {
  ok: 0,
  error: 1,
  /** Nothing to serve, or the repo is not a fit. Also: tool not found. */
  notFit: 2,
  /** A tool changes state and --allow-write was not passed. */
  writeBlocked: 3,
} as const;

export type ErrorCode =
  | "bad_target"
  | "not_found"
  | "rate_limited"
  | "network"
  | "not_a_spec"
  | "bad_args"
  | "no_tool"
  | "not_fit"
  | "write_blocked"
  | "error";

export class JourneyError extends Error {
  constructor(
    message: string,
    public readonly code: ErrorCode = "error",
    public readonly exit: number = EXIT.error,
    public readonly hint?: string,
  ) {
    super(message);
  }
}

/** Turn a low-level failure into something an agent can act on. */
export function classifyError(e: unknown, target?: string): JourneyError {
  if (e instanceof JourneyError) return e;
  const msg = e instanceof Error ? e.message : String(e);
  const cause = e instanceof Error && e.cause instanceof Error ? e.cause.message : "";
  const all = `${msg} ${cause}`;
  if (/Not a directory or remote target/i.test(msg)) {
    return new JourneyError(`No such path or target: ${target ?? msg}`, "bad_target", EXIT.error, "Pass a local directory, github:owner/repo, or an https URL to an OpenAPI spec.");
  }
  if (/\((401|403|429)\)|rate limit/i.test(all)) {
    return new JourneyError(`GitHub refused the download (${msg}).`, "rate_limited", EXIT.error, "Unauthenticated GitHub requests are rate limited. Set GITHUB_TOKEN (or GH_TOKEN), or clone the repo and pass its path.");
  }
  if (/\(404\)/.test(msg) || /Repository not found/i.test(all)) {
    return new JourneyError(`Not found: ${target ?? msg}`, "not_found", EXIT.error, "The repo does not exist or is private. For a private repo set GITHUB_TOKEN with read access, or clone it and pass the path.");
  }
  if (/ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|fetch failed|network|getaddrinfo/i.test(all)) {
    return new JourneyError(`Network error: ${cause || msg}`, "network", EXIT.error, "Check connectivity and proxy settings (HTTPS_PROXY). Local paths work offline.");
  }
  if (/SSRF blocked|Only https URLs/i.test(msg)) {
    return new JourneyError(msg, "bad_target", EXIT.error, "Spec URLs must be public https URLs. For a private or local spec, pass the file's directory.");
  }
  return new JourneyError(msg, "error", EXIT.error);
}

function distance(a: string, b: string): number {
  const dp = Array.from({ length: a.length + 1 }, (_, i) => [i, ...new Array<number>(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) dp[0][j] = j;
  for (let i = 1; i <= a.length; i++)
    for (let j = 1; j <= b.length; j++)
      dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  return dp[a.length][b.length];
}

/** Names close to `name`: substring matches first, then small edit distance. */
export function suggestNames(name: string, names: string[], max = 3): string[] {
  const q = name.toLowerCase();
  const scored = names
    .map((n) => {
      const l = n.toLowerCase();
      const sub = l.includes(q) || q.includes(l) ? 0 : 1;
      return { n, sub, d: distance(q, l) };
    })
    .filter((x) => x.sub === 0 || x.d <= Math.max(3, Math.floor(q.length / 3)))
    .sort((a, b) => a.sub - b.sub || a.d - b.d);
  return scored.slice(0, max).map((x) => x.n);
}

/** Print an error: human line on stderr, JSON envelope on stdout when asked. */
export function emitError(err: JourneyError, json: boolean): void {
  process.stderr.write(`repomcp: ${err.message}\n${err.hint ? `hint: ${err.hint}\n` : ""}`);
  if (json) process.stdout.write(`${JSON.stringify({ ok: false, error: { code: err.code, message: err.message, hint: err.hint, exit: err.exit } })}\n`);
  process.exitCode = err.exit;
}
