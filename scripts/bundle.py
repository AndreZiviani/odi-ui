#!/usr/bin/env python3
"""
Join app.js and every module it imports into one file, for the release assets.

confd closes the connection after each answer, so each module is a request of
its own, and the page cannot run before the last one has arrived.

    scripts/bundle.py <dir>    join into <dir>/app.js, remove the modules joined,
                               and keep app.js and style.css as NAME.gz only

confd sends such a file as it is stored. Nothing is compressed on the stick.

Each module becomes a function that returns its exports, in the order a browser
evaluates them. It reads only the forms web/ uses: `import { a, b as c } from
'./x.js';`, `export function`, `export async function`, `export const name` and
`export { a, b as c };`. Anything else, or an import cycle, stops the build.
"""
import os
import re
import sys
import zlib

IMPORT = re.compile(r"^import\s*\{([^}]*)\}\s*from\s*'\./([\w.-]+)\.js';[ \t]*\n", re.M)
DECL = re.compile(r"^export\s+(?=(?:async\s+)?function\s+([\w$]+)|const\s+([\w$]+))", re.M)
LIST = re.compile(r"^export\s*\{([^}]*)\};?[ \t]*\n?", re.M)
LEFT = re.compile(r"^(?:import\b|export\b).*", re.M)


def names(text):
    """The (name, alias) pairs between the braces."""
    text = re.sub(r"/\*.*?\*/|//[^\n]*", "", text, flags=re.S)
    out = []
    for item in filter(None, (i.strip() for i in text.split(","))):
        m = re.fullmatch(r"([\w$]+)(?:\s+as\s+([\w$]+))?", item)
        if not m:
            sys.exit(f"bundle.py: cannot read the name {item!r}")
        out.append((m.group(1), m.group(2) or m.group(1)))
    return out


def module(directory, name):
    """One module: what it imports, what it exports, and the rest of it."""
    with open(os.path.join(directory, name + ".js"), encoding="utf-8") as f:
        src = f.read()
    imports = [(names(m.group(1)), m.group(2)) for m in IMPORT.finditer(src)]
    src = IMPORT.sub("", src)
    exports = [(n, n) for n in (a or b for a, b in DECL.findall(src))]
    src = DECL.sub("", src)
    for m in LIST.finditer(src):
        exports += names(m.group(1))
    src = LIST.sub("", src)
    left = LEFT.search(src)
    if left:
        sys.exit(f"bundle.py: {name}.js: cannot join: {left.group(0)}")
    return imports, exports, src


def bundle(directory, entry="app"):
    done, path, out = [], [], []

    def visit(name):
        if name in done:
            return
        if name in path:
            sys.exit(f"bundle.py: import cycle: {' > '.join(path + [name])}")
        path.append(name)
        imports, exports, body = module(directory, name)
        for _, dep in imports:
            visit(dep)
        path.pop()
        done.append(name)
        var = "$m_" + re.sub(r"\W", "_", name)
        takes = "".join(
            "const { %s } = $m_%s;\n" % (
                ", ".join(n if n == a else f"{n}: {a}" for n, a in pairs), re.sub(r"\W", "_", dep))
            for pairs, dep in imports)
        gives = ", ".join(a if n == a else f"{a}: {n}" for n, a in exports)
        out.append(f"/* ---- {name}.js ---- */\nconst {var} = (() => {{\n{takes}{body}\nreturn {{ {gives} }};\n}})();\n")

    visit(entry)
    return "".join(out), done


def pack(directory, name):
    """Replace a file with NAME.gz. No time stamp: the same input, the same bytes."""
    plain = os.path.join(directory, name)
    # zlib, as the python of the toolchain image has no gzip module. wbits 31
    # asks for a gzip header, which zlib writes with no time in it.
    z = zlib.compressobj(9, zlib.DEFLATED, 31)
    with open(plain, "rb") as f:
        data = z.compress(f.read()) + z.flush()
    with open(plain + ".gz", "wb") as f:
        f.write(data)
    os.remove(plain)
    print(f"bundle.py: {name}.gz is {len(data)} bytes")


def main():
    if len(sys.argv) != 2:
        sys.exit(__doc__)
    directory = sys.argv[1]
    text, done = bundle(directory)
    for name in done:
        os.remove(os.path.join(directory, name + ".js"))
    with open(os.path.join(directory, "app.js"), "w", encoding="utf-8") as f:
        f.write(text)
    print(f"bundle.py: app.js holds {len(done)} modules, {len(text.encode())} bytes")
    for name in ("app.js", "style.css"):
        pack(directory, name)


if __name__ == "__main__":
    main()
