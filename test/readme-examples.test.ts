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

describe("hand-rolled argv", () => {
  it("positionals come from the script's own usage string", async () => {
    const dir = repo({
      "probe.py": `import sys\nif len(sys.argv) < 3:\n    print("Usage: %s <host> <port> [timeout]" % sys.argv[0]); sys.exit(1)\nprint("probing", sys.argv[1], sys.argv[2])\n`,
      "README.md": "```\npython probe.py example.org 443\n```\n",
    });
    const v = await detectRepo(dir);
    expect(v.fit).toBe(true);
    const t = v.primary!.tools[0];
    expect(Object.keys(t.inputSchema.properties ?? {})).toEqual(["host", "port", "timeout"]);
    expect(t.inputSchema.required).toEqual(["host", "port"]);
    expect(t.description).toContain("(example: probe.py example.org 443)");
    expect(await v.primary!.handlers[t.name]({ host: "a", port: "1" })).toContain("probing a 1");
  });

  it("without a usage string the README example shows the shape and arguments are free", async () => {
    const dir = repo({
      "dl.py": "import sys\nfor f in sys.argv[1:]:\n    print('got', f)\n",
      "README.md": "# dl\n```\npython dl.py a.txt b.txt\n```\n",
    });
    const v = await detectRepo(dir);
    expect(v.fit).toBe(true);
    const t = v.primary!.tools[0];
    expect(Object.keys(t.inputSchema.properties ?? {})).toEqual(["args"]);
    expect(t.description).toContain("(example: dl.py a.txt b.txt)");
    expect((t.inputSchema as { examples?: unknown[] }).examples).toEqual([{ args: ["a.txt", "b.txt"] }]);
    expect(await v.primary!.handlers[t.name]({ args: ["x", "y"] })).toContain("got y");
  });

  it("a hand-rolled script the README never shows is not guessed at", async () => {
    const dir = repo({ "dl.py": "import sys\nfor f in sys.argv[1:]:\n    print('got', f)\n", "README.md": "# dl\nDownloads things.\n" });
    expect((await detectRepo(dir)).fit).toBe(false);
  });
});

describe("interactive programs are not served", () => {
  it("a script that loops on input() is not a fit and says why", async () => {
    const dir = repo({ "menu.py": 'while True:\n    c = input("choice> ")\n    if c == "q":\n        break\n    print("you chose", c)\n', "README.md": "```\npython menu.py\n```\n" });
    const v = await detectRepo(dir);
    expect(v.fit).toBe(false);
    expect(v.kind).toBe("cli");
    expect(v.reason).toMatch(/^Interactive: menu\.py: it reads answers from the terminal/);
    expect(v.primary).toBeUndefined();
  });

  it("a declared command whose sources only ask questions is not installed or run", async () => {
    const dir = repo({
      "pyproject.toml": '[project]\nname = "mitool"\nversion = "1"\n[project.scripts]\nmitool = "mitool.cli:main"\n',
      "mitool/__init__.py": "",
      "mitool/cli.py": 'import sys\nfrom rich.console import Console\nconsole = Console()\ndef main():\n    choice = sys.argv[1] if len(sys.argv) > 1 else console.input("Choice > ")\n    print(choice)\n',
      "README.md": "```\nmitool\n```\n",
    });
    const v = await detectRepo(dir, { install: true });
    expect(v.fit).toBe(false);
    expect(v.reason).toMatch(/^Interactive: mitool/);
  });

  it("a script with an option parser that also confirms with input() is still served", async () => {
    const dir = repo({ "wipe.py": 'import argparse\np = argparse.ArgumentParser(description="Show things")\np.add_argument("--all", action="store_true")\nif __name__ == "__main__":\n    p.parse_args()\n    if input("sure? ") == "y":\n        print("ok")\n' });
    expect((await detectRepo(dir)).fit).toBe(true);
  });

  it("stdin is closed at call time: a prompt gets EOF at once instead of hanging", async () => {
    const { runBinaryAsync } = await import("../src/adapters/cli-crawler.js");
    const t = Date.now();
    const r = await runBinaryAsync("python3", ["-c", "input('x')"], 10_000);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("EOFError");
    expect(Date.now() - t).toBeLessThan(5000);
  });
});
