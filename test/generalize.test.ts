import { describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { looksLikeHelp, parseHelpText } from "../src/adapters/cli-crawler.js";
import { consoleScripts, findDeclaredClis, tomlTableKeys } from "../src/surface/cli.js";

const tmp = () => mkdtempSync(join(tmpdir(), "repomcp-gen-"));
const put = (d: string, f: string, text: string) => (mkdirSync(join(d, f, ".."), { recursive: true }), writeFileSync(join(d, f), text));

describe("TOML spellings of the same table", () => {
  it("reads header, inline, dotted-in-parent and dotted-at-top forms", () => {
    expect(tomlTableKeys('[project]\nname="x"\nscripts.pipx = "a:b"\nscripts."other-cli" = "a:c"\n[tool.y]\n', "project.scripts")).toEqual(["pipx", "other-cli"]);
    expect(tomlTableKeys('[project]\nscripts = { a = "x:y",\n  b = "x:z" }\n', "project.scripts")).toEqual(["a", "b"]);
    expect(tomlTableKeys('project.scripts.solo = "x:y"\n', "project.scripts")).toEqual(["solo"]);
    expect(tomlTableKeys('[ project . scripts ]\nfoo = "x"\n[[tool.z]]\nbar = 1\n', "project.scripts")).toEqual(["foo"]);
    expect(tomlTableKeys('[tool.poetry]\nscripts.p = "x:y"\n', "tool.poetry.scripts")).toEqual(["p"]);
  });
  it("reads entry_points written as an INI string", () => {
    expect(consoleScripts('setup(entry_points="""\n[console_scripts]\nfoo = pkg.cli:main\n""")', false)).toEqual(["foo"]);
  });
});

describe("which declared command is the product", () => {
  it("prefers the command named like the project over helpers in the same repo", () => {
    const d = join(tmp(), "mytool");
    put(d, "Cargo.toml", '[package]\nname = "mytool"\n');
    put(d, "src/main.rs", "fn main(){}");
    put(d, "src/bin/helper.rs", "fn main(){}");
    expect(findDeclaredClis(d).map((c) => c.bin)).toEqual(["mytool", "helper"]);
  });
  it("ranks a helper-folder package below the root manifest", () => {
    const d = join(tmp(), "someapp");
    put(d, "package.json", JSON.stringify({ name: "someapp", bin: { someapp: "./cli.js" } }));
    put(d, "extra/aux/package.json", JSON.stringify({ name: "aux", bin: { aux: "./a.js" } }));
    expect(findDeclaredClis(d).map((c) => c.bin)).toEqual(["someapp", "aux"]);
  });
});

describe("help parsing", () => {
  it("does not take the first word of a sentence under a commands header as a command", () => {
    const help = "usage: x [-h]\n\nsubcommands:\n  Get help for commands with x COMMAND --help\n\n  {a,b}\n    a   Do a\n    b   Do b\n";
    expect(parseHelpText(help).subcommands).toEqual(["a", "b"]);
  });
  it("a crash on startup is not help", () => {
    expect(looksLikeHelp("node:internal\n  throw new ERR_MODULE_NOT_FOUND(x)\nError [ERR_MODULE_NOT_FOUND]: Cannot find package 'x'\n    at foo (file:///a.js:1:2)")).toBe(false);
    expect(looksLikeHelp("Usage: x [options]\n\nOptions:\n  -h  help")).toBe(true);
  });
});
