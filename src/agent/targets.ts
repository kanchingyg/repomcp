import { existsSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { forgetRemoteTarget, parseRemoteTarget, resolveRemoteTarget } from "../adapters/remote-target.js";
import { EXIT, JourneyError } from "./errors.js";

export type ResolvedTarget = {
  /** Directory, or a single spec file, to run detection on. */
  root: string;
  /** What to put in a harness config: abs path, github:owner/repo or the spec URL. */
  canonical: string;
  kind: "local" | "github" | "spec-url";
  /** Set when the target is a spec URL: lets relative `servers` resolve. */
  specUrl?: string;
  empty: boolean;
};

export type TargetOptions = { refresh?: boolean; path?: string; spec?: string };

const OWNER_REPO = /^[\w.-]+\/[\w.-]+$/;

function isEmptyDir(dir: string): boolean {
  try {
    return statSync(dir).isDirectory() && readdirSync(dir).filter((e) => !e.startsWith(".")).length === 0;
  } catch {
    return false;
  }
}

function assertSpecText(file: string): void {
  const head = readFileSync(file, "utf8").slice(0, 400).trimStart().toLowerCase();
  if (head.startsWith("<!doctype") || head.startsWith("<html") || head.startsWith("<")) {
    throw new JourneyError(`That URL returned HTML, not an OpenAPI document.`, "not_a_spec", EXIT.error, "Find the raw openapi.json / swagger.json / openapi.yaml link (often under /docs, /api-docs or /v3/api-docs), or use github:owner/repo.");
  }
}

export async function resolveTarget(arg: string | undefined, opts: TargetOptions = {}): Promise<ResolvedTarget> {
  let t: ResolvedTarget;
  if (!arg || arg.startsWith("-")) {
    t = { root: process.cwd(), canonical: process.cwd(), kind: "local", empty: false };
  } else if (existsSync(resolve(arg))) {
    const abs = resolve(arg);
    t = { root: abs, canonical: abs, kind: "local", empty: false };
  } else {
    const remote = /^github:/i.test(arg) || /^https?:\/\//i.test(arg) ? arg : OWNER_REPO.test(arg) ? `github:${arg}` : undefined;
    if (!remote) {
      throw new JourneyError(`No such path or target: ${arg}`, "bad_target", EXIT.error, "Pass a local directory, github:owner/repo, or an https URL to an OpenAPI spec.");
    }
    const parsed = parseRemoteTarget(remote);
    if (opts.refresh) await forgetRemoteTarget(remote);
    const r = await resolveRemoteTarget(remote);
    if (r.kind === "openapi-url") {
      try {
        assertSpecText(r.localPath);
      } catch (e) {
        rmSync(dirname(r.localPath), { recursive: true, force: true });
        throw e;
      }
      t = { root: r.localPath, canonical: remote, kind: "spec-url", specUrl: remote, empty: false };
    } else {
      t = { root: r.localPath, canonical: parsed.kind === "github" ? `github:${parsed.owner}/${parsed.repo}` : remote, kind: "github", empty: false };
    }
  }
  if (opts.path) {
    const sub = resolve(t.root, opts.path);
    const rel = relative(t.root, sub);
    if (rel.startsWith("..") || isAbsolute(rel) || !existsSync(sub)) {
      throw new JourneyError(`--path ${opts.path} is not a directory inside the repo.`, "bad_args");
    }
    t.root = sub;
  }
  if (opts.spec) {
    const file = resolve(t.root, opts.spec);
    if (!existsSync(file) || !statSync(file).isFile()) throw new JourneyError(`--spec ${opts.spec} is not a file in the repo.`, "bad_args");
    assertSpecText(file);
    t.root = file;
  }
  t.empty = isEmptyDir(t.root);
  return t;
}
