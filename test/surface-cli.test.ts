import { describe, expect, it } from "vitest";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { crawlCliBinary, jsonPreference, looksLikeHelp, parseHelpText, stripAnsi, suggestsMutating, usageModes } from "../src/adapters/cli-crawler.js";
import { findDeclaredClis, manifestAbout, tomlTableKeys } from "../src/surface/cli.js";

describe("help parsing", () => {
    it("skips version/author lines, joins the summary paragraph, reads =VALUE flags and block positionals", () => {
        const help = `ripgrep 14.1.0
Andrew Gallant <jamslam@gmail.com>

ripgrep (rg) recursively searches the current directory
for lines matching a regex pattern.

USAGE:
  rg [OPTIONS] PATTERN [PATH ...]

POSITIONAL ARGUMENTS:
    <PATTERN>
        A regular expression used for searching.

    <PATH>...
        A file or directory to search.

INPUT OPTIONS:
  -e, --regexp=PATTERN            A pattern to search for.
  -z, --search-zip                Search in compressed files.
  --pre=COMMAND
      Search output of COMMAND.
`;
        const p = parseHelpText(help);
        expect(p.summary).toBe("ripgrep (rg) recursively searches the current directory for lines matching a regex pattern.");
        const byName = Object.fromEntries(p.flags.map((f) => [f.name, f]));
        expect(byName.regexp.takesValue).toBe(true);
        expect(byName.search_zip.takesValue).toBe(false);
        expect(byName.pre.description).toBe("Search output of COMMAND.");
        expect(p.positionals.map((x) => [x.name, x.optional])).toEqual([["pattern", false], ["path", false]]);
    });
    it("reads cobra-style command sections with trailing colons", () => {
        const p = parseHelpText(`Work with GitHub.

USAGE
  gh <command> [flags]

CORE COMMANDS
  auth:          Authenticate gh
  pr:            Manage pull requests

ADDITIONAL COMMANDS
  api:           Make a request

FLAGS
  --help      Show help
`);
        expect(p.subcommands).toEqual(["auth", "pr", "api"]);
        expect(p.flags[0].takesValue).toBe(false);
    });
    it("does not treat a capitalised description word as a flag value", () => {
        const p = parseHelpText("Options:\n  --quiet Silence output\n  --name NAME  Who\n  --limit int  How many\n");
        expect(p.flags.map((f) => [f.name, f.takesValue])).toEqual([["quiet", false], ["name", true], ["limit", true]]);
    });
});

describe("declared scripts", () => {
    it("reads [project.scripts] keys", () => {
        expect(tomlTableKeys('[project]\nname="x"\n[project.scripts]\nfoo = "x:main"\nbar-cli = "x:b"\n[tool.y]\n', "project.scripts")).toEqual(["foo", "bar-cli"]);
    });
});

const DOCTOR_HELP = `wrangler-doctor v0.1.2

Usage:
  wrangler-doctor [check] [dir] [options]
  wrangler-doctor migrate-check [dir] [options]
  wrangler-doctor d1-export <sqlite-path> [--schema-only] [--data-only] [--table <name>]

Options:
  --env <name>     Check only a specific environment
  --strict         Exit with code 1 on warnings
  --apply          Apply safe auto-fixes on disk
  --json           Print structured JSON report
  --schema-only    Export only CREATE statements
  --data-only      Export only INSERT statements
  --table <name>   Export only a single table
`;

describe("usage-style help", () => {
    it("splits one usage line per mode, with its own positionals and flags", () => {
        const modes = usageModes(DOCTOR_HELP, "/usr/bin/wrangler-doctor", parseHelpText(DOCTOR_HELP).flags);
        expect(modes.map((m) => m.name)).toEqual(["check", "migrate-check", "d1-export"]);
        const [check, , exp] = modes.map((m) => ({ flags: m.parsed.flags.map((f) => f.name), pos: m.parsed.positionals.map((p) => [p.name, p.optional]) }));
        expect(check.flags).toEqual(["env", "strict", "apply", "json"]);
        expect(check.pos).toEqual([["dir", true]]);
        expect(exp.flags).toEqual(["schema_only", "data_only", "table"]);
        expect(exp.pos).toEqual([["sqlite_path", false]]);
    });
    it("does not split a single usage line or a lone default mode", () => {
        expect(usageModes("Usage:\n  tool [file]\n  tool --version\n", "tool", [])).toEqual([]);
        expect(usageModes("Usage:\n  tool build <dir>\n", "tool", [])).toEqual([]);
    });
});

describe("clean CLI output", () => {
    it("strips ANSI colour and cursor codes", () => {
        expect(stripAnsi("\x1b[31merror\x1b[0m \x1b[2K\x1b]8;;http://x\x07link\x1b]8;;\x07")).toBe("error link");
    });
    it("does not take an error line for help", () => {
        expect(looksLikeHelp("wsl-shadow: unknown argument: --help")).toBe(false);
        expect(looksLikeHelp("error: unrecognized option '-h'")).toBe(false);
        expect(looksLikeHelp("Usage: tool [options]\n  --x  does x")).toBe(true);
    });
    it("prefers --json or --format json when the CLI offers one", () => {
        expect(jsonPreference(parseHelpText("Options:\n  --json  machine-readable report\n"))).toEqual({ name: "json", value: true });
        expect(jsonPreference(parseHelpText("Options:\n  --format <fmt>  output format (text|json)\n"))).toEqual({ name: "format", value: "json" });
        expect(jsonPreference(parseHelpText("Options:\n  --verbose  more\n"))).toBeUndefined();
    });
    it("treats check-like modes as read-only", () => {
        expect(suggestsMutating(["migrate-check"], "x")).toBe(false);
        expect(suggestsMutating(["audit"], "x")).toBe(false);
        expect(suggestsMutating(["d1-export"], "x")).toBe(true);
        expect(suggestsMutating(["apply"], "x")).toBe(true);
    });
    it("reads the manifest description", () => {
        const dir = mkdtempSync(join(tmpdir(), "rm-about-"));
        writeFileSync(join(dir, "package.json"), '{"description":"Shows the PATH shadow."}');
        writeFileSync(join(dir, "pyproject.toml"), '[project]\ndescription = "Py thing"\n');
        expect(manifestAbout(join(dir, "package.json"))).toBe("Shows the PATH shadow.");
        expect(manifestAbout(join(dir, "pyproject.toml"))).toBe("Py thing");
    });
    it("serves a CLI whose help is an error from the manifest, and returns plain text without colour", async () => {
        const dir = mkdtempSync(join(tmpdir(), "rm-cli-"));
        const bin = join(dir, "shadowy");
        writeFileSync(bin, '#!/bin/sh\ncase "$1" in --help|-h|help) echo "shadowy: unknown argument: $1" >&2; exit 2;; esac\nprintf "\\033[32mok\\033[0m node\\n"\n');
        chmodSync(bin, 0o755);
        const d = await crawlCliBinary(bin, { trusted: true, about: "Shows PATH shadowing." });
        expect(d.tools.map((t) => [t.name, t.description])).toEqual([["cli_shadowy", "Shows PATH shadowing."]]);
        expect(await d.handlers.cli_shadowy({})).toBe("ok node");
    });
});

describe("go and usage-header detection", () => {
    it("finds a Go command whose main file is not named main.go", () => {
        const dir = mkdtempSync(join(tmpdir(), "rm-go-"));
        writeFileSync(join(dir, "go.mod"), "module example.com/tool\n");
        mkdirSync(join(dir, "cmd", "tool"), { recursive: true });
        writeFileSync(join(dir, "cmd", "tool", "tool.go"), "package main\n\nfunc main() {}\n");
        mkdirSync(join(dir, "cmd", "lib"), { recursive: true });
        writeFileSync(join(dir, "cmd", "lib", "lib.go"), "package lib\n");
        expect(findDeclaredClis(dir).map((c) => c.bin)).toEqual(["tool"]);
    });
    it("reads positionals from the line under a bare Usage: header, not the header itself", () => {
        const p = parseHelpText("Usage:\n    age [--armor] [-o OUTPUT] [INPUT]\n\nOptions:\n  --armor  Encode as PEM\n");
        expect(p.positionals.map((x) => x.name)).toEqual(["input"]);
    });
});
