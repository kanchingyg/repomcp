import { describe, it, expect } from "vitest";
import {
  classifyAll,
  classifyPath,
  classifyTool,
  extractFacts,
  looksSecretBearing,
  selectDefaultTools,
  applyVerdict,
} from "../src/curate.js";
import type { RepomcpTool } from "../src/types.js";

function t(name: string, description: string, extra: Partial<RepomcpTool> = {}): RepomcpTool {
  return {
    name,
    description,
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    ...extra,
  };
}
const api = (method: string, route: string, file = "apps/api/src/routes/x.ts") =>
  t(`api_${method.toLowerCase()}_${route.replace(/[/:{}]+/g, "_").replace(/^_|_$/g, "")}`, `[static] ${method} ${route} (${file})`);

describe("classifyPath", () => {
  it("separates test, helper, generated and source paths", () => {
    expect(classifyPath("src/__tests__/a.ts")).toBe("test");
    expect(classifyPath("e2e/login.ts")).toBe("test");
    expect(classifyPath("src/a.test.ts")).toBe("test");
    expect(classifyPath("pkg/test_models.py")).toBe("test");
    expect(classifyPath("scripts/wait-http.ts")).toBe("helper");
    expect(classifyPath("tools/seed-sim/gen.py")).toBe("helper");
    expect(classifyPath("apps/api/.wrangler/tmp/dev-x/index.js")).toBe("generated");
    expect(classifyPath("apps/api/src/routes/rucs.ts")).toBe("source");
    expect(classifyPath(undefined)).toBe("source");
  });
});

describe("looksSecretBearing", () => {
  it("flags auth, session, secret and OTP plumbing", () => {
    for (const s of ["create_otp_challenge", "/v1/auth/passkey/login", "load_session", "encrypt_studio_token", "createsession", "webauthn_verify"]) {
      expect(looksSecretBearing(s), s).toBe(true);
    }
  });
  it("leaves ordinary business names alone", () => {
    for (const s of ["list_invoices", "/v1/billing/plans", "format_gs", "hotpot", "footprint"]) {
      expect(looksSecretBearing(s), s).toBe(false);
    }
  });
});

describe("extractFacts", () => {
  it("reads HTTP method and route from api tools", () => {
    const f = extractFacts(api("DELETE", "/v1/things/:id"));
    expect(f.kind).toBe("api");
    expect(f.method).toBe("DELETE");
    expect(f.route).toBe("/v1/things/:id");
    expect(f.sourceFile).toBe("apps/api/src/routes/x.ts");
  });
  it("strips the file stem from code tool names and keeps the raw symbol", () => {
    const f = extractFacts(t("code_ts_wait_http_waithttp", "[ts] Invoke exported function waitHttp (scripts/wait-http.ts)"));
    expect(f.kind).toBe("code");
    expect(f.lang).toBe("ts");
    expect(f.symbol).toBe("waithttp");
    expect(f.rawSymbol).toBe("waitHttp");
    expect(f.documentedDescription).toBe(false);
  });
  it("recognises legacy export tools", () => {
    expect(extractFacts(t("assert_otp", "Invoke exported function assertOtp")).kind).toBe("legacy");
  });
});

describe("classifyTool: HTTP method strictness", () => {
  it("treats GET as read and POST/PUT/PATCH/DELETE as mutate that requires write", () => {
    expect(classifyTool(api("GET", "/v1/plans")).class).toBe("read");
    expect(classifyTool(api("GET", "/v1/plans")).requiresWrite).toBe(false);
    for (const m of ["POST", "PUT", "PATCH", "DELETE"]) {
      const v = classifyTool(api(m, "/v1/plans"));
      expect(v.class, m).toBe("mutate");
      expect(v.requiresWrite, m).toBe(true);
    }
  });
  it("never classifies a POST that sounds like a query as read", () => {
    const v = classifyTool(api("POST", "/v1/search"));
    expect(v.class).toBe("mutate");
    expect(v.requiresWrite).toBe(true);
  });
  it("flags destructive DELETE routes in reasons", () => {
    expect(classifyTool(api("DELETE", "/v1/a/:id")).reasons.join()).toMatch(/DELETE/);
  });
  it("marks auth plumbing routes as secret noise", () => {
    const v = classifyTool(api("POST", "/v1/auth/otp/start"));
    expect(v.class).toBe("secret");
    expect(v.noise).toBe(true);
    expect(v.requiresWrite).toBe(true);
  });
  it("drops wildcard and generated-output routes", () => {
    expect(classifyTool(t("api_get_", "[static] GET * (src/index.ts)")).noise).toBe(true);
    expect(classifyTool(api("GET", "/about/me", "apps/api/.wrangler/tmp/dev-1/index.js")).noise).toBe(true);
  });
  it("prefers shallow collection GET routes over deep parametrised ones", () => {
    const shallow = classifyTool(api("GET", "/v1/billing/plans")).score;
    const deep = classifyTool(api("GET", "/v1/rucs/:rucId/comprobantes/:id/f120/anexo")).score;
    expect(shallow).toBeGreaterThan(deep);
  });
});

describe("classifyTool: code tools", () => {
  const code = (sym: string, file: string, doc = "Invoke exported function X") =>
    t(`code_ts_${file.split("/").pop()!.replace(/\.[^.]+$/, "").replace(/[^a-z0-9]+/gi, "_").toLowerCase()}_${sym.toLowerCase()}`, `[ts] ${doc} (${file})`);

  it("demotes helpers in test, e2e and scripts directories", () => {
    expect(classifyTool(code("seedUser", "test/helpers.ts")).class).toBe("internal");
    expect(classifyTool(code("login", "e2e/auth.ts")).noise).toBe(true);
    expect(classifyTool(code("waitHttp", "scripts/wait-http.ts")).noise).toBe(true);
  });
  it("demotes assert_/hash_/mock_ helpers", () => {
    for (const sym of ["assertCanAdd", "hashToken", "mockClock", "timingSafeEqualHex"]) {
      const v = classifyTool(code(sym, "src/util.ts", `Invoke exported function ${sym}`));
      expect(v.noise, sym).toBe(true);
    }
  });
  it("marks session and OTP plumbing as secret", () => {
    const v = classifyTool(code("consumeOtp", "src/auth.ts"));
    expect(v.class).toBe("secret");
    expect(v.requiresWrite).toBe(true);
  });
  it("classifies mutating verbs and keeps pure helpers readable", () => {
    expect(classifyTool(code("insertBackupRow", "src/db.ts", "Insert a row")).class).toBe("mutate");
    const read = classifyTool(code("calcularPrecioPlan", "src/pricing.ts", "Compute plan price"));
    expect(read.class).toBe("read");
    expect(read.requiresWrite).toBe(false);
  });
  it("scores documented source functions above undocumented ones", () => {
    const documented = classifyTool(code("calcularPrecioPlan", "src/pricing.ts", "Compute plan price")).score;
    const bare = classifyTool(code("calcularPrecioPlan", "src/pricing.ts")).score;
    expect(documented).toBeGreaterThan(bare);
  });
  it("never downgrades an adapter-marked mutating tool", () => {
    const tool = code("computeThing", "src/a.ts", "Compute");
    tool.mutates = true;
    const v = classifyTool(tool);
    expect(v.requiresWrite).toBe(true);
    expect(applyVerdict(tool, v).mutates).toBe(true);
  });
});

describe("classifyTool: scripts and builtins", () => {
  it("treats npm scripts as exec and demotes side-effect names", () => {
    const test = classifyTool(t("npm_script_test", "Run npm script test", { mutates: false }));
    const deploy = classifyTool(t("npm_script_deploy_api", "Run npm script deploy:api", { mutates: false }));
    expect(test.class).toBe("exec");
    expect(test.requiresWrite).toBe(true);
    expect(test.score).toBeGreaterThan(deploy.score);
  });
  it("boosts README-documented scripts", () => {
    const tool = t("npm_script_dev_server", "Run dev");
    const plain = classifyTool(tool).score;
    const boosted = classifyTool(tool, { documentedScripts: new Set(["dev_server"]) }).score;
    expect(boosted).toBeGreaterThan(plain);
  });
  it("pins run_script as exec requiring write", () => {
    const v = classifyTool(t("run_script", "x"));
    expect(v.class).toBe("exec");
    expect(v.requiresWrite).toBe(true);
    expect(classifyTool(t("search_code", "x")).class).toBe("search");
  });
});

describe("classifyAll duplicates", () => {
  it("demotes a legacy export when a code tool covers the same symbol", () => {
    const tools = [
      t("code_ts_a_formatgs", "[ts] Invoke exported function formatGs (src/a.ts)"),
      t("format_gs", "Invoke exported function formatGs"),
    ];
    const { byName } = classifyAll(tools);
    expect(byName.get("format_gs")!.duplicateOf).toBe("code_ts_a_formatgs");
    expect(byName.get("format_gs")!.noise).toBe(true);
    expect(byName.get("code_ts_a_formatgs")!.duplicateOf).toBeUndefined();
  });
  it("demotes numbered clones of the same source symbol", () => {
    const tools = [
      t("code_ts_a_foo", "[ts] Foo (src/a.ts)"),
      t("code_ts_a_foo_2", "[ts] Foo (src/a.ts)"),
    ];
    expect(classifyAll(tools).byName.get("code_ts_a_foo_2")!.noise).toBe(true);
  });
});

describe("selectDefaultTools", () => {
  const many: RepomcpTool[] = [
    t("repo_status", "s"),
    t("search_tools", "s"),
    t("run_script", "s"),
    ...Array.from({ length: 40 }, (_, i) => api("GET", `/v1/r${i}`)),
    ...Array.from({ length: 40 }, (_, i) => api("POST", `/v1/w${i}`)),
  ];
  it("stays small, pins builtins, and hides write-gated tools without --allow-write", () => {
    const cur = classifyAll(many);
    const list = selectDefaultTools(many, cur, { allowWrite: false }).map((x) => x.name);
    expect(list).toContain("repo_status");
    expect(list).toContain("search_tools");
    expect(list).not.toContain("run_script");
    expect(list.some((n) => n.startsWith("api_post_"))).toBe(false);
    expect(list.length).toBeLessThanOrEqual(12);
  });
  it("lists run_script once --allow-write is on, but never noise", () => {
    const cur = classifyAll(many);
    const list = selectDefaultTools(many, cur, { allowWrite: true }).map((x) => x.name);
    expect(list).toContain("run_script");
  });
  it("honours the limit", () => {
    const cur = classifyAll(many);
    expect(selectDefaultTools(many, cur, { allowWrite: false, limit: 5, caps: { api: 99 } }).length).toBeLessThanOrEqual(5);
  });
});
