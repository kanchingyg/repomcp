import { describe, expect, it } from "vitest";
import { goOptions, jsOptions, pythonOptions, rustOptions, shellOptions, staticOptions, toNodes } from "../src/surface/static-opts.js";

const names = (c: { flags: { name: string }[] } | undefined) => (c?.flags ?? []).map((f) => f.name).sort();
const pos = (c: { positionals: { name: string; optional?: boolean }[] } | undefined) => (c?.positionals ?? []).map((p) => `${p.name}${p.optional ? "?" : ""}`);

describe("python: argparse", () => {
  it("reads options, positionals, defaults and choices from the syntax tree", () => {
    const c = pythonOptions(`
import argparse
def main():
    p = argparse.ArgumentParser(description="Check a download folder")
    p.add_argument("folder", help="folder to watch")
    p.add_argument("count", nargs="?", help="how many")
    p.add_argument("-w", "--wait", type=int, default=5, help="seconds")
    p.add_argument("--mode", choices=["fast", "slow"], default="fast")
    p.add_argument("-v", "--verbose", action="store_true", help="talk more")
    p.add_argument("--version", action="version", version="1.0")
    p.parse_args()
if __name__ == "__main__":
    main()
`);
    expect(c?.summary).toBe("Check a download folder");
    expect(pos(c)).toEqual(["folder", "count?"]);
    expect(names(c)).toEqual(["mode", "verbose", "version", "wait"]);
    const wait = c!.flags.find((f) => f.name === "wait")!;
    expect(wait.takesValue).toBe(true);
    expect(wait.short).toBe("w");
    expect(wait.defaultValue).toBe("5");
    expect(c!.flags.find((f) => f.name === "verbose")!.takesValue).toBe(false);
    expect(c!.flags.find((f) => f.name === "mode")!.enumValues).toEqual(["fast", "slow"]);
  });

  it("reads subparsers, argument groups and parent parsers; never runs the file", () => {
    const c = pythonOptions(`
import argparse, os
os.system("touch /tmp/repomcp-should-not-exist")
common = argparse.ArgumentParser(add_help=False)
common.add_argument("--json", action="store_true")
ap = argparse.ArgumentParser(description="tool")
sp = ap.add_subparsers(dest="cmd")
st = sp.add_parser("status", help="show status", parents=[common])
st.add_argument("name")
g = sp.add_parser("get", help="get a thing")
grp = g.add_argument_group("x")
grp.add_argument("--id", required=True)
ap.parse_args()
`);
    expect(c?.subs.map((s) => s.name)).toEqual(["status", "get"]);
    expect(names(c!.subs[0])).toEqual(["json"]);
    expect(pos(c!.subs[0])).toEqual(["name"]);
    expect(c!.subs[0].summary).toBe("show status");
    expect(c!.subs[1].flags[0].description).toMatch(/required/);
  });

  it("reads click groups, options and arguments", () => {
    const c = pythonOptions(`
import click
@click.group()
def cli():
    """Manage things."""
@cli.command()
@click.option("--count", "-c", default=1, help="how many")
@click.option("--shout/--no-shout", default=False)
@click.option("--fmt", type=click.Choice(["json", "text"]))
@click.argument("name")
def hello(name, count, shout, fmt):
    """Say hello."""
@cli.command("list-all")
def lst():
    pass
`);
    expect(c?.summary).toBe("Manage things.");
    expect(c?.subs.map((s) => s.name).sort()).toEqual(["hello", "list-all"]);
    const h = c!.subs.find((s) => s.name === "hello")!;
    expect(names(h)).toEqual(["count", "fmt", "shout"]);
    expect(h.flags.find((f) => f.name === "fmt")!.enumValues).toEqual(["json", "text"]);
    expect(h.flags.find((f) => f.name === "shout")!.takesValue).toBe(false);
    expect(pos(h)).toEqual(["name"]);
    expect(h.summary).toBe("Say hello.");
  });

  it("reads a single click command", () => {
    const c = pythonOptions(`import click\n@click.command()\n@click.option("--url", required=True, help="where")\n@click.argument("files", nargs=-1)\ndef main(url, files):\n    """Fetch."""\nif __name__ == "__main__":\n    main()\n`);
    expect(names(c)).toEqual(["url"]);
    expect(pos(c)).toEqual(["files?"]);
  });

  it("reads typer: run(main), commands, Annotated and Option/Argument", () => {
    const one = pythonOptions(`import typer\ndef main(name: str, count: int = 1, loud: bool = False, tag: str = typer.Option("x", "--tag", "-t", help="a tag")):\n    """Greet."""\ntyper.run(main)\n`);
    expect(pos(one)).toEqual(["name"]);
    expect(names(one)).toEqual(["count", "loud", "tag"]);
    expect(one!.flags.find((f) => f.name === "tag")!.short).toBe("t");
    expect(one!.flags.find((f) => f.name === "loud")!.takesValue).toBe(false);
    const many = pythonOptions(`import typer\nfrom typing import Annotated\napp = typer.Typer()\n@app.command()\ndef show(item: Annotated[str, typer.Argument(help="which")], limit: Annotated[int, typer.Option(help="max")] = 10):\n    """Show it."""\n@app.command()\ndef drop(item: str):\n    pass\napp()\n`);
    expect(many?.subs.map((s) => s.name)).toEqual(["show", "drop"]);
    expect(pos(many!.subs[0])).toEqual(["item"]);
    expect(names(many!.subs[0])).toEqual(["limit"]);
  });

  it("reads optparse and docopt", () => {
    const o = pythonOptions(`from optparse import OptionParser\np = OptionParser()\np.add_option("-f", "--file", dest="f", help="input")\np.add_option("-q", action="store_true")\np.parse_args()\n`);
    expect(names(o)).toEqual(["file", "flag_q"]);
    const d = pythonOptions(`"""Naval.\n\nUsage:\n  naval.py ship new <name>...\n  naval.py -h\n\nOptions:\n  --speed=<kn>  Speed in knots [default: 10].\n  -h --help     Show this.\n"""\nfrom docopt import docopt\nargs = docopt(__doc__)\n`);
    expect(d).toBeDefined();
  });

  it("returns nothing for a script with no argument parser", () => {
    expect(pythonOptions("print('hi')\n")).toBeUndefined();
    expect(pythonOptions("import argparse\nthis is not python (")).toBeUndefined();
  });
});

describe("javascript", () => {
  it("reads commander commands, options and arguments", () => {
    const c = jsOptions(`
const { Command } = require('commander');
const program = new Command();
program.name('tool').description('Does a thing').version('1.2.3');
program.option('-d, --debug', 'output extra debugging').option('-p, --port <number>', 'port', '80');
program.command('serve <dir>').description('serve a dir').option('--open', 'open browser').action(() => {});
const get = program.command('get [key]');
get.description('get a key');
get.requiredOption('-f, --format <fmt>', 'output format');
program.parse();
`);
    expect(c?.summary).toBe("Does a thing");
    expect(names(c)).toEqual(["debug", "port", "version"]);
    expect(c!.flags.find((f) => f.name === "port")!.defaultValue).toBe("80");
    expect(c?.subs.map((s) => s.name)).toEqual(["serve", "get"]);
    expect(pos(c!.subs[0])).toEqual(["dir"]);
    expect(names(c!.subs[0])).toEqual(["open"]);
    expect(names(c!.subs[1])).toEqual(["format"]);
    expect(c!.subs[1].summary).toBe("get a key");
  });

  it("reads yargs options, positionals and commands", () => {
    const c = jsOptions(`
const yargs = require('yargs/yargs');
const argv = yargs(process.argv.slice(2))
  .usage('$0 <file>')
  .option('verbose', { alias: 'v', type: 'boolean', describe: 'chatty' })
  .option('n', { type: 'number', default: 3, describe: 'count' })
  .options({ mode: { choices: ['a', 'b'], demandOption: true, describe: 'mode' } })
  .argv;
`);
    expect(pos(c)).toEqual(["file"]);
    expect(names(c)).toEqual(["flag_n", "mode", "verbose"]);
    expect(c!.flags.find((f) => f.name === "verbose")!.takesValue).toBe(false);
    expect(c!.flags.find((f) => f.name === "mode")!.enumValues).toEqual(["a", "b"]);
    const sub = jsOptions(`const yargs = require('yargs');\nyargs.command('serve [port]', 'start it', (y) => y.option('host', { type: 'string' })).command('stop', 'stop it').argv;`);
    expect(sub?.subs.map((s) => s.name)).toEqual(["serve", "stop"]);
    expect(names(sub!.subs[0])).toEqual(["host"]);
    expect(pos(sub!.subs[0])).toEqual(["port?"]);
  });

  it("reads util.parseArgs", () => {
    const c = jsOptions(`import { parseArgs } from 'node:util';\nconst { values } = parseArgs({ options: { name: { type: 'string', short: 'n' }, loud: { type: 'boolean' } }, allowPositionals: true });`);
    expect(names(c)).toEqual(["loud", "name"]);
    expect(pos(c)).toEqual(["args?"]);
  });
});

describe("go", () => {
  it("reads the flag package and FlagSets", () => {
    const c = goOptions(`
package main
import "flag"
func main() {
  domain := flag.String("domain", "", "domain to check")
  var n int
  flag.IntVar(&n, "n", 3, "how many")
  verbose := flag.Bool("verbose", false, "chatty")
  flag.Parse()
  _ = flag.Arg(0)
}
`);
    expect(names(c)).toEqual(["domain", "flag_n", "verbose"]);
    expect(c!.flags.find((f) => f.name === "domain")!.description).toBe("domain to check");
    expect(c!.flags.find((f) => f.name === "flag_n")!.defaultValue).toBe("3");
    expect(c!.flags.find((f) => f.name === "verbose")!.takesValue).toBe(false);
    expect(pos(c)).toEqual(["arg1?"]);
  });

  it("reads cobra commands, flags, persistent flags and nesting", () => {
    const c = goOptions(`
var rootCmd = &cobra.Command{
  Use:   "app",
  Short: "An app",
}
var getCmd = &cobra.Command{
  Use:   "get <name>",
  Short: "Get a thing",
}
var listCmd = &cobra.Command{Use: "list", Short: "List things"}
func init() {
  rootCmd.PersistentFlags().BoolVarP(&verbose, "verbose", "v", false, "chatty")
  getCmd.Flags().StringVarP(&format, "format", "f", "json", "output format")
  listCmd.Flags().Int("limit", 10, "max rows")
  rootCmd.AddCommand(getCmd, listCmd)
}
`);
    expect(c?.name).toBe("app");
    expect(c?.subs.map((s) => s.name)).toEqual(["get", "list"]);
    expect(names(c!.subs[0])).toEqual(["format", "verbose"]);
    expect(names(c!.subs[1])).toEqual(["limit", "verbose"]);
    expect(pos(c!.subs[0])).toEqual(["name"]);
    expect(c!.subs[0].flags.find((f) => f.name === "format")!.short).toBe("f");
  });
});

describe("rust: clap derive", () => {
  it("reads a derive Parser with options, positionals and doc comments", () => {
    const c = rustOptions(`
use clap::Parser;
/// Check a site
#[derive(Parser, Debug)]
#[command(name = "chk", version)]
struct Cli {
    /// url to check
    url: String,
    /// seconds to wait
    #[arg(short, long, default_value_t = 5)]
    timeout: u32,
    #[arg(long = "out-file")]
    out: Option<String>,
    #[arg(short, long)]
    verbose: bool,
    extra: Vec<String>,
}
`);
    expect(c?.summary).toBe("Check a site");
    expect(pos(c)).toEqual(["url", "extra?"]);
    expect(names(c)).toEqual(["out_file", "timeout", "verbose", "version"]);
    expect(c!.flags.find((f) => f.name === "timeout")!.defaultValue).toBe("5");
    expect(c!.flags.find((f) => f.name === "timeout")!.short).toBe("t");
    expect(c!.flags.find((f) => f.name === "timeout")!.description).toBe("seconds to wait");
    expect(c!.flags.find((f) => f.name === "verbose")!.takesValue).toBe(false);
  });

  it("reads subcommand enums with struct and tuple variants", () => {
    const c = rustOptions(`
#[derive(Parser)]
struct Cli {
    #[command(subcommand)]
    command: Commands,
}
#[derive(Subcommand)]
enum Commands {
    /// Show things
    ShowAll { #[arg(long)] limit: Option<u32> },
    Add(AddArgs),
}
#[derive(Args)]
struct AddArgs {
    name: String,
}
`);
    expect(c?.subs.map((s) => s.name)).toEqual(["show-all", "add"]);
    expect(names(c!.subs[0])).toEqual(["limit"]);
    expect(c!.subs[0].summary).toBe("Show things");
    expect(pos(c!.subs[1])).toEqual(["name"]);
  });
});

describe("shell", () => {
  it("reads getopts and the usage function", () => {
    const c = shellOptions(`#!/bin/bash
usage() {
  cat <<EOF
Usage: $0 [-v] [-o FILE] <host>
  -v        verbose output
  -o FILE   write to FILE
EOF
}
while getopts "vo:h" opt; do
  case $opt in
    v) V=1;;
    o) OUT=$OPTARG;;
    h) usage; exit 0;;
  esac
done
`, "ping.sh");
    expect(names(c)).toEqual(["flag_o", "flag_v"]);
    expect(c!.flags.find((f) => f.name === "flag_o")!.takesValue).toBe(true);
    expect(c!.flags.find((f) => f.name === "flag_v")!.takesValue).toBe(false);
    expect(c!.flags.find((f) => f.name === "flag_v")!.description).toMatch(/verbose/);
    expect(pos(c)).toContain("host");
  });

  it("reads case option loops and subcommand dispatch", () => {
    const c = shellOptions(`#!/bin/sh
case "$1" in
  # show the state
  status) shift; do_status;;
  start|run) do_start;;
  *) echo "usage: $0 {status|start|run}";;
esac
while [ $# -gt 0 ]; do
  case "$1" in
    -f|--file) FILE="$2"; shift 2;;
    --dry-run) DRY=1; shift;;
    --name=*) NAME="\${1#*=}"; shift;;
  esac
done
`, "svc.sh");
    expect(c?.subs.map((s) => s.name)).toEqual(["status", "start", "run"]);
    expect(names(c)).toEqual(["dry_run", "file", "name"]);
    expect(c!.flags.find((f) => f.name === "file")!.takesValue).toBe(true);
    expect(c!.flags.find((f) => f.name === "dry_run")!.takesValue).toBe(false);
  });

  it("reads positionals from header comments, a USAGE message and a $# check; and hand-tested options", () => {
    const c = shellOptions(`#!/bin/bash
#$1 : Folder containing .git directory to scan
#$2 : Folder to put files to
if [ $# -ne 2 ]; then
  echo -e "\\e[33m[*] USAGE: extractor.sh GIT-DIR DEST-DIR\\e[0m";
  exit 1;
fi
`, "extractor.sh");
    expect(pos(c)).toEqual(["git_dir", "dest_dir"]);
    expect(c!.positionals[0].description).toMatch(/Folder containing/);
    const d = shellOptions(`#!/bin/bash
#$1 : URL to download
function get_git_dir() {
  local FLAG="--git-dir="
  for arg in "$@"; do [[ $arg == $FLAG* ]] && echo x; done
}
function nr() { for arg in $@; do if [[ $arg == "--no-redirects" ]]; then return 0; fi; done; }
`, "dump.sh");
    expect(names(d)).toEqual(["git_dir", "no_redirects"]);
    expect(d!.flags.find((f) => f.name === "git_dir")!.takesValue).toBe(true);
    expect(pos(d)).toEqual(["arg1?"]);
  });

  it("finds nothing in a script that reads no arguments", () => {
    expect(shellOptions("#!/bin/bash\nrm -rf ./out\necho done\n", "run.sh")).toBeUndefined();
  });
});

describe("dispatch and nodes", () => {
  it("picks the parser by extension or shebang and turns commands into crawler nodes", () => {
    const c = staticOptions("tool.py", 'import argparse\np = argparse.ArgumentParser()\np.add_argument("x")\np.parse_args()\n');
    expect(c).toBeDefined();
    const nodes = toNodes(c!);
    expect(nodes).toHaveLength(1);
    expect(nodes[0].path).toEqual([]);
    expect(staticOptions("notes.txt", "hello")).toBeUndefined();
  });
});
