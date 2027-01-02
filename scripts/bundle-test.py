#!/usr/bin/env python3
"""
Check scripts/bundle.py, then run scripts/web-check.mjs with the joined app.js
it makes, so that the file the release ships is started too.

Apart from web-check, as the build has python3 and no node, and the node that
runs web-check need not have python3.
"""
import gzip
import os
import shutil
import subprocess
import sys
import tempfile

# Relative: node may be a container that has the checkout under the name the
# shell uses for it, which can go through a link. __file__ is resolved.
HERE = os.path.relpath(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
BUNDLE = os.path.join(HERE, "scripts", "bundle.py")
failed = []


def ok(cond, what):
    print(f"  {'ok  ' if cond else 'FAIL'}  {what}")
    if not cond:
        failed.append(what)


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
    with gzip.open(os.path.join(web, "style.css.gz")) as f, open(os.path.join(HERE, "web", "style.css"), "rb") as g:
        ok(f.read() == g.read(), "bundle: the stylesheet unpacks to web/style.css")
    joined = os.path.join(work, "app.mjs")
    with gzip.open(os.path.join(web, "app.js.gz")) as f, open(joined, "wb") as g:
        g.write(f.read())
    # The same input gives the same bytes: no time stamp in the gzip header.
    with open(os.path.join(web, "app.js.gz"), "rb") as f:
        ok(f.read()[4:8] == b"\0\0\0\0", "bundle: the compressed file carries no time")

    bad = os.path.join(work, "bad")
    os.mkdir(bad)
    for what, app, b, said in (
        ("an import cycle", "import { b } from './b.js';\nexport const a = 1;\n",
         "import { a } from './app.js';\nexport const b = 1;\n", "import cycle"),
        ("an import of another form", "import * as b from './b.js';\n", "export const b = 1;\n", "cannot join"),
        ("an export of another form", "import { b } from './b.js';\n", "export default 1;\n", "cannot join"),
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
