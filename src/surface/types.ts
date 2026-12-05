import type { Candidate } from "./rank.js";
import type { RepomcpTool } from "../types.js";
import type { ToolHandler } from "../adapters/types.js";

/** A machine interface a repo exposes. Each surface brings its own tools. */
export type SurfaceKind = "mcp" | "openapi" | "routes" | "cli" | "library";

export type Surface = {
  kind: SurfaceKind;
  /** Where it was found: spec file, manifest, binary name. */
  source: string;
  label: string;
  confidence: "high" | "medium" | "low";
  /** True when tools actually run (not just describe a call). */
  executable: boolean;
  baseUrl?: string;
  auth?: string[];
  tools: RepomcpTool[];
  handlers: Record<string, ToolHandler>;
  notes: string[];
  /** Set when nothing is served because the program needs a person typing answers: the cause. */
  interactive?: string;
};

/** What a repo is, from an MCP point of view. */
/** "already-mcp": the repo (or the product) already has an MCP server; use that instead of wrapping it. */
export type RepoKind = "already-mcp" | "mcp" | "api" | "cli" | "library" | "app" | "unknown";

export type Verdict = {
  root: string;
  kind: RepoKind;
  /** Whether turning this repo into an MCP makes sense. */
  fit: boolean;
  reason: string;
  surfaces: Surface[];
  /** Surface the server uses by default. */
  primary?: Surface;
  /** Surfaces found but not served by default, with why. */
  skipped: { kind: SurfaceKind; source: string; why: string }[];
  hints: string[];
  /** Every surface found, best first, with its score and the signals behind it. */
  candidates?: Candidate[];
  /** True when several surfaces fit about equally: nothing is served until one is chosen. */
  ambiguous?: boolean;
  /** With `ambiguous`: the top candidates and the flags that pick each. */
  shortlist?: Candidate[];
};
