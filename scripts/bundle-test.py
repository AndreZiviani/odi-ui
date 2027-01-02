#!/usr/bin/env python3
"""
Check scripts/bundle.py, then run scripts/web-check.mjs with the joined app.js
it makes, so that the file the release ships is started too.

Apart from web-check, as the build has python3 and no node, and the node that
runs web-check need not have python3.
"""
import gzip
import os
import re
import shutil
import subprocess
import sys
import tempfile

# Relative: node may be a container that has the checkout under the name the
# shell uses for it, which can go through a link. __file__ is resolved.
HERE = os.path.relpath(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
BUNDLE = os.path.join(HERE, "scripts", "bundle.py")
failed = []

sys.dont_write_bytecode = True
sys.path.insert(0, os.path.join(HERE, "scripts"))
import bundle  # noqa: E402


def ok(cond, what):
    print(f"  {'ok  ' if cond else 'FAIL'}  {what}")
    if not cond:
        failed.append(what)


# Where a comment remover goes wrong: comment marks inside strings, templates and
# regular expressions, indentation that is part of a string, and line breaks that
# end a statement. node runs it before and after; the output must not change.
TRICKY = r"""
/* a whole comment line */
const a = 'http://x'; // trailing
    const b = "/* not a comment */";
const t = `one
    two ${ { k: `
   inner ${1 + 1}
` }.k }

  // three
  end`;
const re = /[/*"'`]+/g;
function f() {
  return /* why
     */ 1;
}
function g() {
  return
  // nothing
  2;
}
let n = 8, m = n / 2 /* half */ / 2; n++ / 1;
const s = 'a\
   b';
  if (typeof /'/ === 'object') n /= 1;
  /*
   * gone
   */
console.log(JSON.stringify([a, b, t, '"/*`x'.match(re), f(), g() === undefined, m, n, s]));
"""


def run_js(name, text):
    put(work, name, text)
    return subprocess.run(["node", os.path.relpath(os.path.join(work, name))], capture_output=True, text=True, timeout=60)


def stripping():
    small = bundle.strip(TRICKY)
    before, after = run_js("a.js", TRICKY), run_js("b.js", small)
    ok(before.returncode == 0 and (before.returncode, before.stdout) == (after.returncode, after.stdout),
       "strip: the script does the same " + after.stderr)
    ok("whole comment" not in small and "gone" not in small and "// nothing" not in small,
       "strip: comments on lines of their own are gone")
    ok("\nconst b" in small and "\nif (typeof" in small and "\n\nfunction" not in small,
       "strip: and the indentation and empty lines")
    ok("\n    two ${" in small and "\n\n  // three\n  end`" in small, "strip: a template string keeps its lines")
    css = 'a::after {\n  content: "/* x */"; /* y */\n}\n\n/* z\n */\n  b { c: url(//d) }\n'
    ok(bundle.strip(css, css=True) == 'a::after {\ncontent: "/* x */"; /* y */\n}\nb { c: url(//d) }\n',
       "strip: a stylesheet: " + repr(bundle.strip(css, css=True)))
    for what, text in (("a string", "const a = 'x\n';\n"), ("a template", "const a = `x\n"), ("a comment", "/* x\n")):
        try:
            bundle.strip(text)
            ok(False, f"strip: {what} that does not end stops the build")
        except SystemExit:
            ok(True, f"strip: {what} that does not end stops the build")


# The parser that node carries. It is not a public module, so a node that moves it
# fails this check loudly rather than leaving the sources unchecked.
SAME_PROGRAM = r"""
const { parse } = require('internal/deps/acorn/acorn/dist/acorn');
const tree = (f) => JSON.stringify(parse(require('fs').readFileSync(f, 'utf8'), { ecmaVersion: 'latest', sourceType: 'module' }),
  (k, v) => (k === 'start' || k === 'end' ? undefined : typeof v === 'bigint' ? String(v) : v));
process.exit(tree(process.argv[1]) === tree(process.argv[2]) ? 0 : 1);
"""


def same_sources(joined):
    """The stripped files of the release against the sources they come from."""
    plain = os.path.join(work, "plain.mjs")
    put(work, "plain.mjs", bundle.bundle(os.path.join(HERE, "web"))[0])
    ran = subprocess.run(["node", "--expose-internals", "-e", SAME_PROGRAM, os.path.relpath(plain),
                          os.path.relpath(joined)], capture_output=True, text=True, timeout=60)
    ok(ran.returncode == 0, "bundle: the stripped app.js parses to the same program " + ran.stderr)
    with open(os.path.join(HERE, "web", "style.css"), encoding="utf-8") as f:
        css = f.read()
    rules = lambda s: " ".join(re.sub(r"/\*.*?\*/", " ", s, flags=re.S).split())
    ok(rules(css) == rules(bundle.strip(css, css=True)), "bundle: and the stylesheet keeps every rule")


def join(directory):
    return subprocess.run([sys.executable, "-I", BUNDLE, directory], capture_output=True, text=True, timeout=60)


def put(directory, name, text):
    with open(os.path.join(directory, name), "w", encoding="utf-8") as f:
        f.write(text)


# In the checkout, which is all a node in a container sees.
work = tempfile.mkdtemp(prefix=".bundle-test-", dir=HERE)
try:
    web = os.path.join(work, "web")
    shutil.copytree(os.path.join(HERE, "web"), web)
    ran = join(web)
    ok(ran.returncode == 0, "bundle: web/ joins " + ran.stderr)
    left = " ".join(sorted(f for f in os.listdir(web) if ".js" in f or ".css" in f))
    ok(left == "app.js.gz login.js style.css.gz",
       "bundle: the joined app.js and the stylesheet are left compressed only: " + left)
    # odi-oss takes an asset folder without this one for an empty one.
    ok(os.path.isfile(os.path.join(web, "index.html")), "bundle: index.html stays as it is")
    with gzip.open(os.path.join(web, "style.css.gz"), "rt") as f, open(os.path.join(HERE, "web", "style.css")) as g:
        ok(f.read() == bundle.strip(g.read(), css=True), "bundle: the stylesheet unpacks to web/style.css, stripped")
    joined = os.path.join(work, "app.mjs")
    with gzip.open(os.path.join(web, "app.js.gz")) as f, open(joined, "wb") as g:
        g.write(f.read())
    # The same input gives the same bytes: no time stamp in the gzip header.
    with open(os.path.join(web, "app.js.gz"), "rb") as f:
        ok(f.read()[4:8] == b"\0\0\0\0", "bundle: the compressed file carries no time")

    same_sources(joined)
    stripping()

    bad = os.path.join(work, "bad")
    os.mkdir(bad)
    for what, app, b, said in (
        ("an import cycle", "import { b } from './b.js';\nexport const a = 1;\n",
         "import { a } from './app.js';\nexport const b = 1;\n", "import cycle"),
        ("an import of another form", "import * as b from './b.js';\n", "export const b = 1;\n", "cannot join"),
        ("an export of another form", "import { b } from './b.js';\n", "export default 1;\n", "cannot join"),
        # Only the first name of a list is read as exported.
        ("a name the module does not export", "import { c } from './b.js';\n", "export const b = 1, c = 2;\n",
         "does not export"),
    ):
        put(bad, "app.js", app)
        put(bad, "b.js", b)
        ran = join(bad)
        ok(ran.returncode != 0 and said in ran.stderr, f"bundle: {what} is refused")

    with open(os.path.join(HERE, "Makefile"), encoding="utf-8") as f:
        ok("scripts/bundle.py $(BUILD)/assets && tar " in f.read(), "bundle: make assets joins before it packs")

    sys.stdout.flush()
    rc = subprocess.run(["node", os.path.join(HERE, "scripts", "web-check.mjs"), os.path.relpath(joined)],
                        timeout=600).returncode
finally:
    shutil.rmtree(work, ignore_errors=True)
sys.exit(1 if failed else rc)
