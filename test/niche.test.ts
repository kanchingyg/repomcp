import { mkdirSync, mkdtempSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { detectRepo } from "../src/surface/detect.js";

function repo(files: Record<string, string>, exec: string[] = []): string {
  const dir = mkdtempSync(join(tmpdir(), "niche-"));
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(join(dir, name, ".."), { recursive: true });
    writeFileSync(join(dir, name), text);
    if (exec.includes(name)) chmodSync(join(dir, name), 0o755);
  }
  return dir;
}

describe("single-purpose repos", () => {
  it("serves a lone argparse script without --install: its options are read from the source", async () => {
    const dir = repo({
      "steam_done.py": 'import argparse\ndef main():\n    p = argparse.ArgumentParser(description="Is the download done")\n    p.add_argument("appid", help="app id")\n    p.parse_args()\nif __name__ == "__main__":\n    main()\n',
      "README.md": "# steam-done\nChecks if a Steam download finished.\n",
    });
    const v = await detectRepo(dir);
    expect(v.kind).toBe("cli");
    expect(v.fit).toBe(true);
    expect(v.primary?.tools.length).toBeGreaterThan(0);
  });

  it("a script whose options cannot be read statically still waits for --install and says why", async () => {
    const dir = repo({ "odd.py": 'import sys\nif "--help" in sys.argv:\n    print("usage")\nelse:\n    import argparse\n    p = argparse.ArgumentParser()\n    exec("p.add_argument(\'--x\')")\n    p.parse_args()\nif __name__ == "__main__":\n    pass\n' });
    const before = await detectRepo(dir);
    expect(before.fit).toBe(false);
    expect(before.hints.join(" ")).toMatch(/--install/);
  });

  it("serves a status-checker script as read-only when its own help says it only reports", async () => {
    const dir = repo({ "done.py": 'import argparse\ndef main():\n    p = argparse.ArgumentParser(description="Report whether a download folder stopped growing")\n    p.add_argument("folder", help="folder")\n    p.add_argument("--wait", type=int, default=5, help="seconds")\n    p.parse_args()\nif __name__ == "__main__":\n    main()\n' });
    const v = await detectRepo(dir, { install: true });
    const tool = v.primary?.tools.find((t) => t.name === "cli_done");
    expect(tool?.mutates).toBe(false);
    expect(tool?.inputSchema.required).toEqual(["folder"]);
    expect(Object.keys(tool?.inputSchema.properties ?? {}).sort()).toEqual(["folder", "wait"]);
  });

  it("does not run a script that never mentions --help", async () => {
    const dir = repo({ "run.sh": "#!/bin/bash\nrm -rf ./out\necho done\n" }, ["run.sh"]);
    const v = await detectRepo(dir, { install: true });
    expect(v.fit).toBe(false);
    expect(v.hints.join(" ")).toMatch(/handle --help safely/);
  });

  it("turns a Makefile into tools and hides chores", async () => {
    const dir = repo({ Makefile: "build:\n\t@echo b\n\nstatus: ## show status\n\t@echo ok\n\ndeploy: ## push to prod\n\t@echo d\n" });
    const v = await detectRepo(dir);
    expect(v.fit).toBe(true);
    expect(v.primary?.tools.map((t) => t.name).sort()).toEqual(["make_deploy", "make_status"]);
    expect(v.primary?.tools.find((t) => t.name === "make_status")?.mutates).toBe(false);
    expect(v.primary?.tools.find((t) => t.name === "make_deploy")?.mutates).toBe(true);
  });

  it("reads justfile recipes and package.json scripts", async () => {
    const j = await detectRepo(repo({ justfile: "# show status\nstatus:\n    echo ok\n\n# push\ndeploy target=\"prod\":\n    echo {{target}}\n" }));
    expect(j.primary?.tools.length).toBe(2);
    const n = await detectRepo(repo({ "package.json": '{"name":"x","private":true,"scripts":{"status":"echo ok","deploy":"echo d","build":"tsc"}}' }));
    expect(n.primary?.tools.map((t) => t.name).sort()).toEqual(["npm_deploy", "npm_status"]);
  });

  it("serves a one-file HTTP utility", async () => {
    const dir = repo({ "app.py": 'from flask import Flask\napp = Flask(__name__)\n@app.route("/ping")\ndef ping(): return "ok"\n@app.route("/temp/<city>")\ndef temp(city): return city\n' });
    const v = await detectRepo(dir);
    expect(v.kind).toBe("api");
    expect(v.fit).toBe(true);
  });

  it("reports an existing MCP server instead of wrapping it, with the command to use", async () => {
    const dir = repo({
      "package.json": JSON.stringify({ name: "@acme/thing-mcp", version: "1.0.0", description: "MCP server for thing", bin: { "thing-mcp": "./server.js" }, dependencies: { "@modelcontextprotocol/sdk": "1.0.0" } }),
      "server.js": "#!/usr/bin/env node\n",
      "README.md": '# thing-mcp\n\nAdd to your client:\n\n```json\n{"mcpServers": {"thing": {"command": "npx", "args": ["-y", "@acme/thing-mcp"], "env": {"THING_TOKEN": "x"}}}}\n```\n',
    });
    const v = await detectRepo(dir);
    expect(v.kind).toBe("already-mcp");
    expect(v.fit).toBe(false);
    expect(v.primary).toBeUndefined();
    expect(v.hints.join("\n")).toContain('"args": ["-y","@acme/thing-mcp"]');
    expect(v.hints.join("\n")).toContain("THING_TOKEN");
  });

  it("points a product at the MCP server its README names", async () => {
    const dir = repo({ "README.md": '# Thing\n\nA hosted notes product.\n\nMCP:\n\n```json\n{"mcpServers": {"thing": {"url": "https://mcp.thing.example/mcp"}}}\n```\n', "src/index.ts": "export const x = 1;\n" });
    const v = await detectRepo(dir);
    expect(v.kind).toBe("already-mcp");
    expect(v.hints.join("\n")).toContain("https://mcp.thing.example/mcp");
  });
});

describe("generic classes from the niche3 misses", () => {
  it("a course or lab scaffold is not a tool, and says why", async () => {
    const v = await detectRepo(repo({
      "README.md": "# PA\n\nThis is the programming assignment of the class Intro to Systems at a university.\n\nTo initialize, run `bash init.sh part1`.\n",
      "init.sh": '#!/bin/bash\n# usage: init name\nfunction init() { echo $1; }\ninit "$1"\n',
      Makefile: "submit:\n\tgit gc\n",
    }, ["init.sh"]));
    expect(v.fit).toBe(false);
    expect(v.reason).toContain("scaffold");
  });

  it("a declared python command with a parser in source and README calls is served even when the README opens like an app", async () => {
    const dir = repo({
      "setup.py": 'from setuptools import setup\nsetup(name="thing", entry_points={"console_scripts": ["thg=thing.cli:main"]})\n',
      "thing/__init__.py": "",
      "thing/cli.py": 'import argparse\ndef main():\n    p = argparse.ArgumentParser()\n    p.add_argument("url")\n    p.add_argument("-q", "--quality")\n    p.add_argument("-o", "--output")\n    p.parse_args()\n',
      "README.md": "# Thing\n\nA self-hosted web service API for fetching things.\n\n## CLI\n\n```bash\nthg https://x.example/a -q high -o out\n```\n",
    });
    const v = await detectRepo(dir);
    expect(v.fit).toBe(true);
    expect(v.primary?.tools.length).toBeGreaterThan(0);
  });

  it("npm scripts that are all lifecycle names are not a toolbox", async () => {
    const v = await detectRepo(repo({ "package.json": '{"name":"x","private":true,"scripts":{"start":"node a","deploy":"d","test":"t"}}' }));
    expect(v.primary).toBeUndefined();
  });
});
