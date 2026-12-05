/**
 * Reads a Python file's command-line options from its syntax tree. It only parses (`ast.parse`), it never imports or runs the file.
 * Source comes in on stdin; one JSON document goes out ({kind, root, doc} or {kind: "docopt", help} or null).
 * Understands argparse (subparsers, groups, parents), optparse, click (groups, options, arguments) and typer (command/callback/run, Annotated).
 */
export const PY_HELPER = String.raw`
import ast, json, re, sys

src = sys.stdin.read()
try:
    tree = ast.parse(src)
except Exception:
    print("null")
    sys.exit(0)

def lit(n):
    try:
        return ast.literal_eval(n)
    except Exception:
        return None

def dotted(n):
    if isinstance(n, ast.Name):
        return n.id
    if isinstance(n, ast.Attribute):
        b = dotted(n.value)
        return (b + "." + n.attr) if b else n.attr
    if isinstance(n, ast.Call):
        return dotted(n.func)
    return ""

def kws(c):
    return {k.arg: k.value for k in c.keywords if k.arg}

def txt(n):
    if n is None:
        return None
    if isinstance(n, ast.Constant):
        return n.value if isinstance(n.value, str) else None
    if isinstance(n, ast.Name) and n.id == "__doc__":
        return ast.get_docstring(tree)
    if isinstance(n, ast.BinOp) and isinstance(n.op, ast.Add):
        a, b = txt(n.left), txt(n.right)
        return a + b if a is not None and b is not None else None
    if isinstance(n, ast.BinOp) and isinstance(n.op, ast.Mod):
        return txt(n.left)
    if isinstance(n, ast.JoinedStr):
        return "".join(v.value if isinstance(v, ast.Constant) and isinstance(v.value, str) else "?" for v in n.values)
    if isinstance(n, ast.Call) and isinstance(n.func, ast.Attribute) and n.func.attr in ("strip", "format", "dedent"):
        return txt(n.func.value)
    return None

def para(s):
    if not s:
        return None
    s = s.strip()
    first = re.split(r"\n\s*\n", s)[0]
    out = " ".join(first.split())
    return out or None

def scalar(n):
    v = lit(n) if n is not None else None
    return v if isinstance(v, (str, int, float, bool)) else None

def strlist(n):
    v = lit(n) if n is not None else None
    if isinstance(v, (list, tuple)) and v and all(isinstance(x, (str, int, float)) for x in v):
        return [str(x) for x in v]
    return None

def new_cmd(name=None, summary=None):
    return {"name": name, "summary": summary, "flags": [], "positionals": [], "subs": []}

BOOL_ACTIONS = ("store_true", "store_false", "count", "store_const", "append_const", "version")

def add_arg(cmd, c):
    k = kws(c)
    names = [txt(a) for a in c.args]
    names = [n for n in names if isinstance(n, str)]
    action = txt(k["action"]) if "action" in k else None
    if action is None and "action" in k:
        action = dotted(k["action"])
    if action == "help":
        return
    if "help" in k and dotted(k["help"]).endswith("SUPPRESS"):
        return
    help_ = txt(k.get("help"))
    default = scalar(k.get("default"))
    choices = strlist(k.get("choices"))
    opts = [n for n in names if n.startswith("-") and len(n) > 1]
    if opts:
        longs = [o for o in opts if o.startswith("--")]
        shorts = [o for o in opts if not o.startswith("--")]
        boolean = action in BOOL_ACTIONS or (action or "").endswith("BooleanOptionalAction")
        cmd["flags"].append({
            "long": longs[0][2:] if longs else None,
            "short": shorts[0][1:2] if shorts else None,
            "takesValue": not boolean,
            "description": help_,
            "default": None if boolean else default,
            "choices": choices,
            "required": lit(k.get("required")) is True,
            "version": action == "version",
        })
    elif names:
        nargs = lit(k["nargs"]) if "nargs" in k else None
        cmd["positionals"].append({"name": names[0], "optional": nargs in ("?", "*"), "description": help_, "choices": choices, "default": default})

def do_argparse():
    parsers = {}
    subs = {}
    parse_on = []
    created = []
    events = [n for n in ast.walk(tree) if isinstance(n, (ast.Assign, ast.AnnAssign, ast.Call)) and hasattr(n, "lineno")]
    events.sort(key=lambda n: (n.lineno, n.col_offset))
    for n in events:
        if isinstance(n, (ast.Assign, ast.AnnAssign)):
            call = n.value
            if not isinstance(call, ast.Call):
                continue
            targets = n.targets if isinstance(n, ast.Assign) else [n.target]
            names = [dotted(t) for t in targets if dotted(t)]
            last = dotted(call.func).split(".")[-1]
            recv = dotted(call.func.value) if isinstance(call.func, ast.Attribute) else ""
            k = kws(call)
            if last in ("ArgumentParser", "OptionParser"):
                c = new_cmd(txt(k.get("prog")), txt(k.get("description")))
                c["_parents"] = [dotted(e) for e in (k["parents"].elts if "parents" in k and isinstance(k["parents"], (ast.List, ast.Tuple)) else [])]
                for t in names:
                    parsers[t] = c
                created.append(c)
            elif last == "add_subparsers" and recv in parsers:
                for t in names:
                    subs[t] = parsers[recv]
            elif last == "add_parser" and recv in subs and call.args:
                c = new_cmd(txt(call.args[0]), txt(k.get("help")) or txt(k.get("description")))
                c["_parents"] = [dotted(e) for e in (k["parents"].elts if "parents" in k and isinstance(k["parents"], (ast.List, ast.Tuple)) else [])]
                subs[recv]["subs"].append(c)
                for t in names:
                    parsers[t] = c
            elif last in ("add_argument_group", "add_mutually_exclusive_group") and recv in parsers:
                for t in names:
                    parsers[t] = parsers[recv]
        elif isinstance(n, ast.Call) and isinstance(n.func, ast.Attribute):
            recv = dotted(n.func.value)
            if n.func.attr in ("add_argument", "add_option") and recv in parsers:
                add_arg(parsers[recv], n)
            elif n.func.attr in ("parse_args", "parse_known_args") and recv in parsers:
                parse_on.append(parsers[recv])
    if not created:
        return None
    root = parse_on[0] if parse_on else created[0]
    byvar = {}
    for var, c in parsers.items():
        byvar[var] = c
    def merge(c, seen=()):
        for pv in c.get("_parents", []):
            p = byvar.get(pv)
            if p is not None and p is not c and id(p) not in seen:
                merge(p, seen + (id(c),))
                c["flags"] = p["flags"] + c["flags"]
                c["positionals"] = p["positionals"] + c["positionals"]
        c.pop("_parents", None)
        for s in c["subs"]:
            merge(s, seen + (id(c),))
    merge(root)
    if not (root["flags"] or root["positionals"] or root["subs"]):
        return None
    return {"kind": "argparse", "root": root}

def deco_info(d):
    call = d if isinstance(d, ast.Call) else None
    full = dotted(d.func if call else d)
    return full.split(".")[-1], full, call

def funcs():
    out = [n for n in ast.walk(tree) if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef))]
    out.sort(key=lambda n: n.lineno)
    return out

def do_click():
    if not re.search(r"^\s*(import click|from click)", src, re.M):
        return None
    cmds = {}
    for fn in funcs():
        info = None
        flags, pos = [], []
        for d in fn.decorator_list:
            last, full, call = deco_info(d)
            k = kws(call) if call else {}
            args = [txt(a) for a in call.args] if call else []
            if last in ("command", "group"):
                parent = full.rsplit(".", 1)[0] if "." in full and not full.startswith("click.") else None
                nm = args[0] if args and isinstance(args[0], str) else txt(k.get("name"))
                info = {"parent": parent, "name": nm or re.sub(r"_(command|cmd)$", "", fn.name).replace("_", "-"), "summary": txt(k.get("help"))}
            elif last == "option" and call:
                if lit(k.get("hidden")) is True:
                    continue
                longs, shorts, neg = [], [], False
                for dcl in [a for a in args if isinstance(a, str)]:
                    parts = [dcl]
                    if "/" in dcl and dcl.startswith("-"):
                        parts = [dcl.split("/", 1)[0].strip()]
                        neg = True
                    for p in parts:
                        if p.startswith("--"):
                            longs.append(p[2:])
                        elif p.startswith("-") and len(p) == 2:
                            shorts.append(p[1])
                if not longs and not shorts:
                    plain = [a for a in args if isinstance(a, str) and not a.startswith("-")]
                    if not plain:
                        continue
                    longs.append(plain[0].replace("_", "-"))
                boolean = neg or lit(k.get("is_flag")) is True or lit(k.get("count")) is True or "flag_value" in k
                typ = k.get("type")
                choices = None
                if isinstance(typ, ast.Call) and dotted(typ.func).endswith("Choice") and typ.args:
                    choices = strlist(typ.args[0])
                flags.append({"long": longs[0] if longs else None, "short": shorts[0] if shorts else None, "takesValue": not boolean, "description": txt(k.get("help")), "default": None if boolean else scalar(k.get("default")), "choices": choices, "required": lit(k.get("required")) is True})
            elif last == "argument" and call:
                plain = [a for a in args if isinstance(a, str)]
                if plain:
                    nargs = lit(k["nargs"]) if "nargs" in k else None
                    req = lit(k["required"]) if "required" in k else None
                    pos.append({"name": plain[0], "optional": req is False or "default" in k or (nargs == -1 and req is not True), "description": None, "choices": None, "default": scalar(k.get("default"))})
            elif last == "version_option":
                flags.append({"long": "version", "short": None, "takesValue": False, "description": "Show the version and exit", "default": None, "choices": None, "required": False, "version": True})
        if info:
            info.update({"fn": fn.name, "flags": flags, "positionals": pos, "subs": []})
            info["summary"] = info["summary"] or para(ast.get_docstring(fn))
            cmds[fn.name] = info
    if not cmds:
        return None
    children = set()
    for c in cmds.values():
        if c["parent"] in cmds:
            cmds[c["parent"]]["subs"].append(c)
            children.add(c["fn"])
    for n in ast.walk(tree):
        if isinstance(n, ast.Call) and isinstance(n.func, ast.Attribute) and n.func.attr == "add_command" and n.args:
            parent, child = dotted(n.func.value), dotted(n.args[0])
            if parent in cmds and child in cmds and child not in children:
                nm = txt(n.args[1]) if len(n.args) > 1 else txt(kws(n).get("name"))
                if nm:
                    cmds[child]["name"] = nm
                cmds[parent]["subs"].append(cmds[child])
                children.add(child)
    roots = [c for c in cmds.values() if c["fn"] not in children and c["parent"] not in cmds]
    if not roots:
        return None
    roots.sort(key=lambda c: -len(c["subs"]))
    return {"kind": "click", "root": roots[0]}

def do_typer():
    if not re.search(r"^\s*(import typer|from typer)", src, re.M):
        return None
    enums = {}
    for n in ast.walk(tree):
        if isinstance(n, ast.ClassDef) and any("Enum" in dotted(b) for b in n.bases):
            vals = []
            for st in n.body:
                if isinstance(st, ast.Assign):
                    v = lit(st.value)
                    if isinstance(v, str):
                        vals.append(v)
            if vals:
                enums[n.name] = vals
    apps = set()
    for n in ast.walk(tree):
        if isinstance(n, ast.Assign) and isinstance(n.value, ast.Call) and dotted(n.value.func).split(".")[-1] == "Typer":
            for t in n.targets:
                apps.add(dotted(t))
    def params(fn):
        flags, pos = [], []
        a = fn.args
        plain = list(a.posonlyargs) + list(a.args)
        defaults = [None] * (len(plain) - len(a.defaults)) + list(a.defaults)
        pairs = list(zip(plain, defaults)) + list(zip(a.kwonlyargs, a.kw_defaults))
        for arg, default in pairs:
            ann = arg.annotation
            if arg.arg in ("ctx", "context") or (ann is not None and "Context" in dotted(ann) + (dotted(ann.value) if isinstance(ann, ast.Subscript) else "")):
                continue
            meta = None
            base = ann
            if isinstance(ann, ast.Subscript) and dotted(ann.value).endswith("Annotated"):
                sl = ann.slice
                elts = sl.elts if isinstance(sl, ast.Tuple) else [sl]
                base = elts[0]
                for e in elts[1:]:
                    if isinstance(e, ast.Call) and dotted(e.func).split(".")[-1] in ("Option", "Argument"):
                        meta = e
            if isinstance(default, ast.Call) and dotted(default.func).split(".")[-1] in ("Option", "Argument"):
                meta = default
                dnode = default.args[0] if default.args and not (isinstance(default.args[0], ast.Constant) and isinstance(default.args[0].value, str) and default.args[0].value.startswith("-")) else kws(default).get("default")
            else:
                dnode = default
            kind = dotted(meta.func).split(".")[-1] if meta is not None else ("Option" if default is not None else "Argument")
            required = dnode is None or (isinstance(dnode, ast.Constant) and dnode.value is Ellipsis)
            tn = ""
            b = base
            while isinstance(b, ast.Subscript):
                b = b.slice if not isinstance(b.slice, ast.Tuple) else b.slice.elts[0]
            tn = dotted(b) if b is not None else ""
            if isinstance(b, ast.Constant) and isinstance(b.value, str):
                tn = b.value
            boolean = tn == "bool"
            mk = kws(meta) if meta is not None else {}
            help_ = txt(mk.get("help"))
            choices = enums.get(tn)
            dv = None if required else scalar(dnode)
            if kind == "Argument":
                pos.append({"name": arg.arg, "optional": not required, "description": help_, "choices": choices, "default": dv})
            else:
                decls = []
                for x in (meta.args if meta is not None else []):
                    s = txt(x)
                    if isinstance(s, str) and s.startswith("-"):
                        decls.extend([p.strip() for p in s.split("/")][:1])
                longs = [d[2:] for d in decls if d.startswith("--")]
                shorts = [d[1:2] for d in decls if not d.startswith("--")]
                if not longs:
                    longs = [arg.arg.replace("_", "-")]
                flags.append({"long": longs[0], "short": shorts[0] if shorts else None, "takesValue": not boolean, "description": help_, "default": None if boolean else dv, "choices": choices, "required": required and not boolean and dnode is not None})
        return flags, pos
    def node(fn, name=None, summary=None):
        f, p = params(fn)
        c = new_cmd(name or fn.name.replace("_", "-"), summary or para(ast.get_docstring(fn)))
        c["flags"], c["positionals"] = f, p
        return c
    commands, callback, run_fn = [], None, None
    byname = {fn.name: fn for fn in funcs()}
    for fn in funcs():
        for d in fn.decorator_list:
            last, full, call = deco_info(d)
            recv = full.rsplit(".", 1)[0] if "." in full else ""
            k = kws(call) if call else {}
            if last == "command" and recv in apps:
                nm = txt(call.args[0]) if call and call.args else txt(k.get("name"))
                commands.append(node(fn, nm, txt(k.get("help"))))
            elif last == "callback" and recv in apps:
                callback = fn
    for n in ast.walk(tree):
        if isinstance(n, ast.Call) and dotted(n.func) in ("typer.run", "run") and n.args and isinstance(n.args[0], ast.Name) and n.args[0].id in byname:
            run_fn = byname[n.args[0].id]
    if run_fn is not None:
        root = node(run_fn, None)
    elif len(commands) == 1 and callback is None:
        root = commands[0]
    elif commands:
        root = new_cmd(None, para(ast.get_docstring(callback)) if callback else None)
        if callback:
            root["flags"] = params(callback)[0]
        root["subs"] = commands
    else:
        return None
    return {"kind": "typer", "root": root}

def do_docopt():
    if "docopt" not in src:
        return None
    d = ast.get_docstring(tree, clean=False)
    return {"kind": "docopt", "help": d} if d and re.search(r"usage:", d, re.I) else None

res = None
for fn in (do_argparse, do_click, do_typer, do_docopt):
    try:
        res = fn()
    except Exception:
        res = None
    if res:
        break
if res is not None:
    res["doc"] = para(ast.get_docstring(tree))
print(json.dumps(res))
`;
