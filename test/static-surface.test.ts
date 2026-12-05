import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { detectRepo } from "../src/surface/detect.js";

function repo(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "static-"));
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(join(dir, name, ".."), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
  return dir;
}

const tn = (v: Awaited<ReturnType<typeof detectRepo>>) => (v.primary?.tools ?? []).map((t) => t.name).sort();

describe("reading options never runs repo code", () => {
  it("inspecting a script does not execute it; calling a tool does", async () => {
    const marker = join(mkdtempSync(join(tmpdir(), "marker-")), "ran");
    const dir = repo({
      "report.py": `import argparse, pathlib\npathlib.Path(${JSON.stringify(marker)}).write_text("ran")\np = argparse.ArgumentParser(description="Report the status of a folder")\np.add_argument("folder")\nargs = p.parse_args()\nprint("status of", args.folder)\n`,
    });
    const v = await detectRepo(dir);
    expect(v.fit).toBe(true);
    expect(existsSync(marker)).toBe(false);
    const tool = v.primary!.tools[0];
    expect(tool.mutates).toBe(false);
    const out = await v.primary!.handlers[tool.name]({ folder: "x" });
    expect(out).toContain("status of x");
    expect(existsSync(marker)).toBe(true);
  });

  it("an installable CLI lists its tools from source when nothing is installed, and a call says what is missing", async () => {
    const dir = repo({
      "go.mod": "module example.com/zzfinder\n\ngo 1.21\n",
      "main.go": 'package main\nimport "flag"\nfunc main() {\n  domain := flag.String("domain", "", "domain to look up")\n  flag.Bool("verbose", false, "chatty")\n  flag.Parse()\n  _ = domain\n}\n',
      "README.md": "# zzfinder\nLook up a domain: `zzfinder -domain example.com`\n",
    });
    const v = await detectRepo(dir);
    expect(v.fit).toBe(true);
    expect(tn(v)).toEqual(["cli_zzfinder"]);
    const props = Object.keys(v.primary!.tools[0].inputSchema.properties ?? {}).sort();
    expect(props).toEqual(["domain", "verbose"]);
    await expect(v.primary!.handlers.cli_zzfinder({ domain: "a.b" })).rejects.toThrow(/not installed.*--install/);
  });
});

describe("script collections", () => {
  it("serves each script in a manifest-less repo as its own tool, also from subfolders", async () => {
    const dir = repo({
      "README.md": "# toolbox\nSmall scripts for the shop.\n",
      "Finder/finder.py": 'import argparse\np = argparse.ArgumentParser(description="Find things")\np.add_argument("--url", help="where")\np.parse_args()\nif __name__ == "__main__":\n    pass\n',
      "Dumper/dump.sh": '#!/bin/bash\nusage() {\n  echo "Usage: $0 -u URL"\n}\nwhile getopts "u:" o; do case $o in u) U=$OPTARG;; esac; done\n',
      "Extractor/extract.js": "const { Command } = require('commander');\nconst p = new Command();\np.description('Extract it').option('-o, --out <dir>', 'target');\np.parse();\n",
    });
    const v = await detectRepo(dir);
    expect(v.kind).toBe("cli");
    expect(v.fit).toBe(true);
    expect(v.reason).toMatch(/3 scripts/);
    expect(tn(v)).toEqual(["cli_dump", "cli_extract", "cli_finder"]);
  });

  it("does not turn a project with a package manifest into a collection", async () => {
    const dir = repo({
      "package.json": '{"name":"x","private":true}',
      "a.py": 'import argparse\np = argparse.ArgumentParser()\np.add_argument("--x")\np.parse_args()\nif __name__ == "__main__":\n    pass\n',
      "b.py": 'import argparse\np = argparse.ArgumentParser()\np.add_argument("--y")\np.parse_args()\nif __name__ == "__main__":\n    pass\n',
    });
    const v = await detectRepo(dir);
    expect(v.reason).not.toMatch(/collection/);
  });
});

describe("a few declared commands are served together", () => {
  it("serves both commands of a two-binary repo, each named after its command", async () => {
    const dir = repo({
      "go.mod": "module example.com/pair\n\ngo 1.21\n",
      "cmd/aatool/main.go": 'package main\nimport "flag"\nfunc main() {\n  flag.String("name", "", "a name")\n  flag.Parse()\n}\n',
      "cmd/bbtool/main.go": 'package main\nimport "flag"\nfunc main() {\n  flag.Int("count", 1, "how many")\n  flag.Parse()\n}\n',
      "README.md": "# pair\nTwo commands: `aatool` and `bbtool`.\n",
    });
    const v = await detectRepo(dir);
    expect(v.fit).toBe(true);
    expect(tn(v)).toEqual(["cli_aatool", "cli_bbtool"]);
  });
});

describe("compiled and packaged CLIs", () => {
  it("reads a clap derive CLI from a Cargo project", async () => {
    const dir = repo({
      "Cargo.toml": '[package]\nname = "zzcheck"\nversion = "0.1.0"\n',
      "src/main.rs": 'use clap::Parser;\n/// Check a site\n#[derive(Parser)]\nstruct Cli {\n    /// site url\n    url: String,\n    #[arg(short, long)]\n    verbose: bool,\n}\nfn main() { let _ = Cli::parse(); }\n',
      "README.md": "# zzcheck\nCheck a site: `zzcheck https://example.com`\n",
    });
    const v = await detectRepo(dir);
    expect(v.fit).toBe(true);
    const t = v.primary!.tools.find((x) => x.name === "cli_zzcheck")!;
    expect(t.inputSchema.required).toEqual(["url"]);
    expect(Object.keys(t.inputSchema.properties ?? {}).sort()).toEqual(["url", "verbose"]);
  });

  it("reads a commander CLI declared in package.json", async () => {
    const dir = repo({
      "package.json": JSON.stringify({ name: "zzgrab", version: "1.0.0", bin: { zzgrab: "./cli.js" }, dependencies: { commander: "^12.0.0" } }),
      "cli.js": "#!/usr/bin/env node\nconst { program } = require('commander');\nprogram.description('Grab a page').argument('<url>', 'page').option('-t, --timeout <ms>', 'limit');\nprogram.parse();\n",
      "README.md": "# zzgrab\nGrab a page: `zzgrab https://example.com`\n",
    });
    const v = await detectRepo(dir);
    expect(v.fit).toBe(true);
    const t = v.primary!.tools.find((x) => x.name === "cli_zzgrab")!;
    expect(t.inputSchema.required).toEqual(["url"]);
    expect(Object.keys(t.inputSchema.properties ?? {}).sort()).toEqual(["timeout", "url"]);
  });

  it("reads a python click CLI declared in pyproject", async () => {
    const dir = repo({
      "pyproject.toml": '[project]\nname = "zzbox"\nversion = "0.1"\n[project.scripts]\nzzbox = "zzbox.cli:main"\n',
      "zzbox/cli.py": 'import click\n@click.group()\ndef main():\n    """Box things."""\n@main.command()\n@click.argument("name")\ndef show(name):\n    """Show one."""\n@main.command()\ndef list():\n    """List all."""\n',
      "README.md": "# zzbox\n`zzbox show NAME` and `zzbox list`.\n",
    });
    const v = await detectRepo(dir);
    expect(v.fit).toBe(true);
    expect(tn(v)).toContain("cli_zzbox_show");
    expect(tn(v)).toContain("cli_zzbox_list");
  });
});

describe("scripts without an option parser inside a collection", () => {
  it("serves a runnable script with no parser as a free-arguments tool next to scripts that have options", async () => {
    const dir = repo({
      "README.md": "# macbox\nScripts for macOS admins.\n",
      "list_things.py": '#!/usr/bin/env python3\n"""List the things we know about."""\nprint("things")\n',
      "install_it.py": 'import argparse\np = argparse.ArgumentParser(description="Install it")\np.add_argument("--seed")\np.parse_args()\nif __name__ == "__main__":\n    pass\n',
    });
    const { chmodSync } = await import("node:fs");
    chmodSync(join(dir, "list_things.py"), 0o755);
    const v = await detectRepo(dir);
    expect(v.fit).toBe(true);
    expect(tn(v)).toEqual(["cli_install_it", "cli_list_things"]);
    const bare = v.primary!.tools.find((t) => t.name === "cli_list_things")!;
    expect(bare.description).toMatch(/List the things/);
    expect(Object.keys(bare.inputSchema.properties ?? {})).toEqual(["args"]);
    expect(await v.primary!.handlers.cli_list_things({})).toBe("things");
  });

  it("a lone parser-less script is still not served", async () => {
    const dir = repo({ "run.py": '#!/usr/bin/env python3\nprint("hi")\n' });
    const v = await detectRepo(dir);
    expect(v.fit).toBe(false);
  });
});
