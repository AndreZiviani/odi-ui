#!/usr/bin/env python3
"""
Join app.js and every module it imports into one file, for the release assets.

confd closes the connection after each answer, so each module is a request of
its own, and the page cannot run before the last one has arrived.

    scripts/bundle.py <dir>    join into <dir>/app.js, remove the modules joined,
                               and keep app.js and style.css as NAME.gz only,
                               without their comment lines and indentation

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
    done, path, out, given = [], [], [], {}

    def visit(name):
        if name in done:
            return
        if name in path:
            sys.exit(f"bundle.py: import cycle: {' > '.join(path + [name])}")
        path.append(name)
        imports, exports, body = module(directory, name)
        for pairs, dep in imports:
            visit(dep)
            # Taken from an object, a name that is not there is only undefined.
            for n, _ in pairs:
                if n not in given[dep]:
                    sys.exit(f"bundle.py: {name}.js: {dep}.js does not export {n}")
        given[name] = {a for _, a in exports}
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


# A keyword after which a "/" starts a regular expression, not a division.
BEFORE_REGEX = {"return", "typeof", "instanceof", "in", "of", "new", "delete", "void",
                "throw", "case", "do", "else", "yield", "await"}
WORD = re.compile(r"[\w$]+")


def skip_to(src, i, end, what):
    """From just after an opening quote or "/", past the closing `end`."""
    in_class = False
    while i < len(src):
        c = src[i]
        if c == "\\":
            i += 2
            continue
        if c == "\n":
            break
        if end == "/" and c in "[]":
            in_class = c == "["
        elif c == end and not in_class:
            return i + 1
        i += 1
    sys.exit(f"bundle.py: line {src.count(chr(10), 0, i) + 1}: {what} does not end")


def skim(src, css):
    """The comments of src, and the positions no line may be trimmed at: the
    ones inside a string or a template string. It knows strings, comments, and for
    JavaScript regular expressions and templates. A "/" after "}" is taken for
    a regular expression. Where it guesses wrong, a string or a regular
    expression runs to the end of its line, and that stops the build."""
    comments, kept = [], []
    braces = []         # open "{": True for the "${" of a template
    regex_next = True   # what a "/" would start here
    template = None     # where the template string being read began
    i = 0
    while i < len(src):
        c = src[i]
        if template is not None:
            if c == "\\":
                i += 2
                continue
            if c == "`" or src.startswith("${", i):
                kept.append((template, i))
                template = None
                regex_next = c != "`"
                if c != "`":
                    braces.append(True)
                    i += 1
            i += 1
        elif src.startswith("/*", i):
            end = src.find("*/", i + 2)
            if end < 0:
                sys.exit("bundle.py: a comment does not end")
            comments.append((i, end + 2))
            i = end + 2
        elif src.startswith("//", i) and not css:
            end = src.find("\n", i)
            end = len(src) if end < 0 else end
            comments.append((i, end))
            i = end
        elif c in "'\"":
            end = skip_to(src, i + 1, c, "a string")
            kept.append((i, end))   # a "\" may carry it over a line break
            i = end
            regex_next = False
        elif css:
            i += 1
        elif c == "`":
            template = i
            i += 1
        elif c == "/" and regex_next:
            i = skip_to(src, i + 1, "/", "a regular expression")
            regex_next = False
        elif WORD.match(src, i):
            m = WORD.match(src, i)
            regex_next = m.group(0) in BEFORE_REGEX and src[i - 1:i] != "."
            i = m.end()
        elif src.startswith("++", i) or src.startswith("--", i):
            i += 2
        elif c == "{":
            braces.append(False)
            regex_next = True
            i += 1
        elif c == "}":
            if braces and braces.pop():
                template = i
            regex_next = True
            i += 1
        else:
            if not c.isspace():
                regex_next = c not in ")]"
            i += 1
    if template is not None or braces and not css:
        sys.exit("bundle.py: a template string or a brace does not end")
    return comments, kept


def strip(src, css=False):
    """Without the comments that fill whole lines, without the indentation, and
    without empty lines. Every line break between two pieces of code stays, so
    no statement is joined to another."""
    comments, kept = skim(src, css)
    drop = []
    for start, end in comments:
        first = src.rfind("\n", 0, start) + 1
        last = src.find("\n", end)
        last = len(src) if last < 0 else last + 1
        if not src[first:start].strip() and not src[end:last].strip():
            drop.append((first, last))
    for m in re.finditer(r"^[ \t]+|^\n", src, re.M):
        drop.append(m.span())
    out, at = [], 0
    for first, last in sorted(drop):
        if any(a < first <= b for a, b in kept):
            continue
        if last > at:
            out.append(src[at:max(first, at)])
            at = last
    out.append(src[at:])
    return "".join(out)


def pack(directory, name):
    """Replace a file with NAME.gz, stripped. No time stamp: the same input, the
    same bytes."""
    plain = os.path.join(directory, name)
    # zlib, as the python of the toolchain image has no gzip module. wbits 31
    # asks for a gzip header, which zlib writes with no time in it.
    z = zlib.compressobj(9, zlib.DEFLATED, 31)
    with open(plain, encoding="utf-8") as f:
        text = strip(f.read(), css=name.endswith(".css"))
    data = z.compress(text.encode()) + z.flush()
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
