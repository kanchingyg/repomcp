import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildArgv } from "../src/adapters/cli-crawler.js";
import { detectRepo } from "../src/surface/detect.js";
import { commandNames, examplesFor, freeExamples, shellTokens, taskExamples } from "../src/surface/examples.js";

function repo(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "ex-"));
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(join(dir, name, ".."), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
  return dir;
}

const CHECK = `import argparse
p = argparse.ArgumentParser(description="Check a folder")
p.add_argument("--path", help="folder to check")
p.add_argument("--wait", type=int, default=1, help="seconds")
p.add_argument("-q", "--quiet", action="store_true")
if __name__ == "__main__":
    p.parse_args()
`;

describe("README invocations as data", () => {
  it("splits like a shell and stops at pipes, redirects and substitutions", () => {
    expect(shellTokens(`python check.py --path "~/My Files" -q | head`)).toEqual(["python", "check.py", "--path", "~/My Files", "-q"]);
    expect(shellTokens("x $(date)")).toBeUndefined();
  });

  it("adds the README example to the description and as schema examples; ~ and repo-relative files are resolved", async () => {
    const dir = repo({
      "check.py": CHECK,
      "sample.txt": "x",
      "README.md": "# check\n\n```bash\n$ pip install foo\n$ python check.py --path ~/Downloads --wait 3\npython3 check.py sample.txt   # wrong shape\n```\n\nOr `python check.py -q --path sample.txt`.\n",
    });
    const v = await detectRepo(dir);
    expect(v.fit).toBe(true);
    const t = v.primary!.tools[0];
    expect(t.description).toMatch(/\(example: check\.py --path ~\/Downloads --wait 3; check\.py -q --path sample\.txt\)$/);
    const ex = (t.inputSchema as { examples?: Record<string, unknown>[] }).examples!;
    expect(ex).toHaveLength(2);
    expect(ex[0]).toEqual({ path: join(homedir(), "Downloads"), wait: "3" });
    expect(ex[1]).toEqual({ quiet: true, path: join(dir, "sample.txt") });
  });

  it("drops lines that use an option the tool does not have, usage syntax, and help calls", () => {
    const dir = repo({ "README.md": "```\nmytool status foo --bogus\nmytool status <name>\nmytool status --help\nmytool status web\nsudo mytool status db\n```\n" });
    const parsed = { subcommands: [], flags: [], positionals: [{ name: "name", takesValue: true, positional: true, optional: false }] };
    const ex = examplesFor(dir, commandNames("mytool"), ["status"], parsed);
    expect(ex.map((e) => e.text)).toEqual(["mytool status web", "mytool status db"]);
    expect(ex[0].args).toEqual({ name: "web" });
  });

  it("free arguments and task runner examples", () => {
    const dir = repo({ "README.md": "```\n./run.sh a b\nmake deploy ENV=prod\nnpm run dev -- --port 3000\n```\n" });
    expect(freeExamples(dir, commandNames("run.sh"))[0].args).toEqual({ args: ["a", "b"] });
    expect(taskExamples(dir, "make", "deploy")[0].args).toEqual({ args: ["ENV=prod"] });
    expect(taskExamples(dir, "npm", "dev")[0].args).toEqual({ args: ["--port", "3000"] });
  });
});

describe("global options go on each subcommand tool", () => {
  const TOOL = `import argparse
common = argparse.ArgumentParser(add_help=False)
common.add_argument("--config", help="config file")
p = argparse.ArgumentParser(description="Manage things")
p.add_argument("-v", "--verbose", action="store_true", help="chatty")
p.add_argument("--profile", help="profile name")
sub = p.add_subparsers(dest="cmd")
s = sub.add_parser("status", parents=[common], help="show status")
s.add_argument("name")
l = sub.add_parser("list", help="list things")
l.add_argument("--all", action="store_true")
if __name__ == "__main__":
    p.parse_args()
`;

  it("argparse root options appear on every subcommand and are passed before the subcommand word", async () => {
    const dir = repo({ "tool.py": TOOL });
    const v = await detectRepo(dir);
    const byName = Object.fromEntries(v.primary!.tools.map((t) => [t.name, Object.keys(t.inputSchema.properties ?? {}).sort()]));
    expect(byName.cli_tool_status).toEqual(["config", "name", "profile", "verbose"]);
    expect(byName.cli_tool_list).toEqual(["all", "profile", "verbose"]);
  });

  it("buildArgv puts a parent's option ahead of the subcommand", () => {
    const parsed = {
      subcommands: [],
      flags: [
        { name: "all", long: "all", takesValue: false },
        { name: "profile", long: "profile", takesValue: true, before: true },
        { name: "verbose", long: "verbose", short: "v", takesValue: false, before: true },
      ],
      positionals: [],
    };
    expect(buildArgv("tool", ["list"], parsed, { all: true, profile: "dev", verbose: true })).toEqual(["--profile=dev", "-v", "list", "--all"]);
  });
});
