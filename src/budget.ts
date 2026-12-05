/** Wall-clock budget for one inspection. Probing a repo (crawling a CLI's help, scanning files) stops when it runs out and the answer says so. */
export const DEFAULT_INSPECT_BUDGET_MS = 10_000;

let deadline = Infinity;
let limit = 0;
const cut: string[] = [];

/** Milliseconds from a flag or REPOMCP_INSPECT_BUDGET_MS; 0 or "off" means no limit. */
export function parseInspectBudget(raw: string | undefined): number | undefined {
  if (raw === undefined || raw === "") return undefined;
  if (raw === "off") return 0;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) throw new Error(`--inspect-budget must be a whole number of milliseconds, or "off" (got ${raw}).`);
  return n;
}

export function startInspectBudget(ms?: number): void {
  limit = ms ?? parseInspectBudget(process.env.REPOMCP_INSPECT_BUDGET_MS) ?? DEFAULT_INSPECT_BUDGET_MS;
  deadline = limit > 0 ? Date.now() + limit : Infinity;
  cut.length = 0;
}

export const budgetExpired = (): boolean => Date.now() > deadline;

/** Milliseconds left, at most `cap`: a single probe never outlives the budget by more than a moment. */
export const budgetLeft = (cap: number): number => Math.max(1000, Math.min(cap, deadline - Date.now()));

/** Run work that has its own timeout (an install) without it eating the inspection budget. */
export function outsideBudget<T>(fn: () => T): T {
  const t0 = Date.now();
  try {
    return fn();
  } finally {
    if (deadline !== Infinity) deadline += Date.now() - t0;
  }
}

export function noteCut(what: string): void {
  if (!cut.includes(what)) cut.push(what);
}

/** One hint when something was left unprobed, or nothing. */
export function budgetHint(): string | undefined {
  return cut.length ? `Inspection stopped at its ${limit}ms budget, so the result is partial (${cut.join("; ")}). Raise it with --inspect-budget <ms> or REPOMCP_INSPECT_BUDGET_MS (0 = no limit).` : undefined;
}
