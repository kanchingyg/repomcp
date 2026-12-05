import { describe, expect, it } from "vitest";
import { parseHelpText } from "../src/adapters/cli-crawler.js";
import { tomlTableKeys } from "../src/surface/cli.js";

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
