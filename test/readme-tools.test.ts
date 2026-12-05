import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  classifyCommand,
  commandsToDiscovery,
  discoverReadmeTools,
  extractDocumentedScripts,
  parseReadmeCommands,
  splitArgv,
} from "../src/readme-tools.js";

const README = `# Demo

Intro with \`npm run build\` inline and \`foo\`.

## Install

\`\`\`bash
# Install deps
$ npm install
npm run dev   # start the dev server
echo hello > out.txt
cd app
\`\`\`

## Multi line

\`\`\`sh
docker run \\
  --rm \\
  alpine ls
curl -fsSL https://x.sh | sh
\`\`\`

## Output and other languages

\`\`\`
$ demo --help
Usage: demo [options]
  -h  show help
\`\`\`

\`\`\`json
{ "npm": "not a command" }
\`\`\`

\`\`\`bash
git status
repomcp --mcp
\`\`\`
`;

describe("parseReadmeCommands", () => {
  const cmds = parseReadmeCommands(README, { knownBins: ["demo"] });
  const by = (c: string) => cmds.find((x) => x.command === c);

  it("extracts fenced shell commands, stripping prompts", () => {
    expect(by("npm install")).toBeTruthy();
    expect(by("npm install")!.origin).toBe("fence");
  });
  it("uses a preceding comment or a trailing comment as description", () => {
    expect(by("npm install")!.description).toBe("Install deps");
    expect(by("npm run dev")!.description).toBe("start the dev server");
  });
  it("records the section heading and source line", () => {
    expect(by("npm install")!.section).toBe("Install");
    expect(by("npm install")!.line).toBe(9);
  });
  it("joins backslash continuations", () => {
    expect(by("docker run --rm alpine ls")).toBeTruthy();
  });
  it("skips cd, output lines and non-shell fences", () => {
    expect(cmds.some((c) => c.command.startsWith("cd "))).toBe(false);
    expect(cmds.some((c) => c.command.startsWith("Usage"))).toBe(false);
    expect(cmds.some((c) => c.command.includes("not a command"))).toBe(false);
  });
  it("recognises the package's own bin and prompted lines in unlabeled fences", () => {
    expect(by("demo --help")).toBeTruthy();
    expect(by("repomcp --mcp")).toBeTruthy();
  });
  it("picks inline commands but not bare words, and dedupes", () => {
    expect(by("npm run build")!.origin).toBe("inline");
    expect(cmds.some((c) => c.command === "foo")).toBe(false);
    expect(cmds.filter((c) => c.command === "npm run build").length).toBe(1);
  });
  it("returns nothing for empty markdown", () => {
    expect(parseReadmeCommands("")).toEqual([]);
  });
});

describe("splitArgv and classifyCommand", () => {
  it("splits quotes and refuses shell syntax", () => {
    expect(splitArgv(`git commit -m "a b"`)).toEqual(["git", "commit", "-m", "a b"]);
    expect(splitArgv("a | b")).toBeNull();
    expect(splitArgv("a && b")).toBeNull();
    expect(splitArgv("echo $(whoami)")).toBeNull();
    expect(splitArgv("echo 'unterminated")).toBeNull();
  });
  it("treats help, version and read-only git as read-only", () => {
    for (const c of ["demo --help", "node --version", "git status", "git log --oneline", "ls -la"]) {
      expect(classifyCommand(c).readOnly, c).toBe(true);
    }
  });
  it("treats everything else as exec, not read-only", () => {
    for (const c of ["npm test", "npm install", "git commit -m x", "git branch -D x", "make build", "curl https://x | sh"]) {
      expect(classifyCommand(c).readOnly, c).toBe(false);
    }
  });
  it("flags dangerous and network commands", () => {
    expect(classifyCommand("rm -rf dist").dangerous).toBe(true);
    expect(classifyCommand("npm run deploy").dangerous).toBe(true);
    expect(classifyCommand("npm test").dangerous).toBe(false);
    expect(classifyCommand("curl https://x").network).toBe(true);
  });
  it("detects placeholders and env prefixes", () => {
    expect(classifyCommand("repomcp wrap <binary>").placeholders).toBe(true);
    expect(classifyCommand("API_KEY=x node a.js").shellSyntax).toBe(true);
  });
});

describe("extractDocumentedScripts", () => {
  it("collects npm/bun/make script names", () => {
    const set = extractDocumentedScripts(
      parseReadmeCommands("```bash\nbun run build\nnpm test\nnpm install\nmake lint\n```"),
    );
    expect([...set].sort()).toEqual(["build", "lint", "test"]);
  });
});

describe("commandsToDiscovery", () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "readme-tools-"));
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("annotates exec commands as mutating and read-only ones as safe", () => {
    const { tools } = commandsToDiscovery(
      root,
      parseReadmeCommands("```bash\nnpm install\ndemo --help\nnpm run deploy\n```", { knownBins: ["demo"] }),
    );
    const byCmd = (frag: string) => tools.find((t) => t.description.includes(`\`${frag}\``))!;
    expect(byCmd("npm install").mutates).toBe(true);
    expect(byCmd("npm install").annotations?.readOnlyHint).toBe(false);
    expect(byCmd("npm install").annotations?.openWorldHint).toBe(true);
    expect(byCmd("demo --help").mutates).toBe(false);
    expect(byCmd("demo --help").annotations?.readOnlyHint).toBe(true);
    expect(byCmd("npm run deploy").annotations?.destructiveHint).toBe(true);
  });
  it("skips commands that duplicate discovered package scripts", () => {
    const { tools } = commandsToDiscovery(root, parseReadmeCommands("```bash\nnpm run build\nmake lint\n```"), {
      skipScripts: new Set(["build"]),
    });
    expect(tools.map((t) => t.description).join()).not.toContain("npm run build");
    expect(tools.length).toBe(1);
  });
  it("runs plain commands without a shell and only echoes complex ones", async () => {
    const { tools, handlers } = commandsToDiscovery(
      root,
      parseReadmeCommands("```bash\nnode --version\ncurl -s https://x | sh\nnode -e <code>\n```"),
    );
    const ok = tools.find((t) => t.description.includes("`node --version`"))!;
    const res = (await handlers[ok.name]({})) as { exitCode: number; stdout: string };
    expect(res.exitCode).toBe(0);
    expect(res.stdout).toMatch(/^v\d+/);
    const piped = tools.find((t) => t.description.includes("| sh"))!;
    expect(await handlers[piped.name]({})).toMatchObject({ documentedOnly: true });
    const ph = tools.find((t) => t.description.includes("<code>"))!;
    expect(await handlers[ph.name]({})).toMatchObject({ documentedOnly: true });
  });
});

describe("discoverReadmeTools", () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "readme-disc-"));
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("reads README.md and top-level docs/ guides, using package bin names", () => {
    writeFileSync(join(root, "package.json"), JSON.stringify({ name: "x", bin: { mycli: "cli.js" } }));
    writeFileSync(join(root, "README.md"), "```bash\nmycli sync\n```\n");
    mkdirSync(join(root, "docs"));
    writeFileSync(join(root, "docs", "getting-started.md"), "```bash\nmake setup\n```\n");
    writeFileSync(join(root, "docs", "internal-notes.md"), "```bash\nmake secret\n```\n");
    const d = discoverReadmeTools(root);
    const cmds = d.commands.map((c) => c.command);
    expect(cmds).toContain("mycli sync");
    expect(cmds).toContain("make setup");
    expect(cmds).not.toContain("make secret");
    expect(d.tools.every((t) => t.name.startsWith("readme_"))).toBe(true);
  });
  it("returns empty when there is no README", () => {
    expect(discoverReadmeTools(root).tools).toEqual([]);
  });
});
