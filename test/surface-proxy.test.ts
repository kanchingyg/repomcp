import { describe, expect, it } from "vitest";
import { needsProxyReexec, nodeSupportsEnvProxy } from "../src/proxy.js";

describe("proxy re-exec", () => {
    it("knows which Node versions honor NODE_USE_ENV_PROXY", () => {
        expect(nodeSupportsEnvProxy("22.23.5")).toBe(true);
        expect(nodeSupportsEnvProxy("22.20.0")).toBe(false);
        expect(nodeSupportsEnvProxy("24.4.0")).toBe(false);
        expect(nodeSupportsEnvProxy("24.5.0")).toBe(true);
        expect(nodeSupportsEnvProxy("20.11.0")).toBe(false);
    });
    it("re-execs only when a proxy is set and not yet enabled", () => {
        expect(needsProxyReexec({ HTTPS_PROXY: "http://p:1" }, "22.23.0")).toBe(true);
        expect(needsProxyReexec({}, "22.23.0")).toBe(false);
        expect(needsProxyReexec({ HTTPS_PROXY: "x", NODE_USE_ENV_PROXY: "1" }, "22.23.0")).toBe(false);
        expect(needsProxyReexec({ HTTPS_PROXY: "x", REPOMCP_NO_REEXEC: "1" }, "22.23.0")).toBe(false);
        expect(needsProxyReexec({ HTTPS_PROXY: "x" }, "18.0.0")).toBe(false);
    });
});
