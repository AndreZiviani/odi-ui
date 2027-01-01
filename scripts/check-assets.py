#!/usr/bin/env python3
"""
Assert web/ and the daemon's asset table agree, in both directions.

The static table in src/http.c and the packaged languages.list form a
list of literals so that nothing derived from a request reaches the filesystem.
That safety property costs a second list, and two lists drift:

  a file in web/ with no row      dead weight on a jffs2 partition that is
                                  already half spent, and a module the page
                                  imports but the daemon answers 404 for
  a row with no file              a 404 nobody notices until the page is blank

Neither fails loudly on its own, and neither is visible without a device.
"""
import os
import re
import subprocess
import sys

HERE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))

src = open(os.path.join(HERE, "src", "http.c"), encoding="utf-8").read()
m = re.search(r"const struct web_asset web_assets\[\] = \{(.*?)\n\};", src, re.S)
if not m:
    print("could not find web_assets[] in src/http.c", file=sys.stderr)
    sys.exit(1)

rows = re.findall(r'\{\s*"([^"]+)"\s*,\s*"([^"]+)"\s*,\s*"([^"]+)"\s*\}', m.group(1))
table_files = {f for _, f, _ in rows}
table_urls = [u for u, _, _ in rows]

on_disk = {f for f in os.listdir(os.path.join(HERE, "web"))
           if f.endswith((".js", ".css", ".html", ".json"))}

# Check the actual manifest generator used by the package and preview.
manifest = subprocess.check_output(["sh", "scripts/language-files.sh"], cwd=HERE, text=True)
for name in manifest.splitlines():
    table_files.add(name)
    table_urls.append("/" + name)

problems = []
for f in sorted(on_disk - table_files):
    problems.append(f"web/{f} is not in web_assets[] — the daemon will 404 it")
for f in sorted(table_files - on_disk):
    problems.append(f"web_assets[] lists {f}, which does not exist in web/")
if len(table_urls) != len(set(table_urls)):
    problems.append("web_assets[] has a duplicate url")

# Every module the page imports must itself be served.
for f in sorted(on_disk):
    if not f.endswith(".js"):
        continue
    body = open(os.path.join(HERE, "web", f), encoding="utf-8").read()
    for dep in re.findall(r"from\s+'\./([A-Za-z0-9_.-]+)'", body):
        if dep not in table_files:
            problems.append(f"web/{f} imports {dep}, which web_assets[] does not serve")


# confd streams each asset through filebuf in chunks (serve_static in
# src/http.c), so no buffer size limits a file; STATIC_MAX there is a guard
# that refuses a stray huge file with a 500. Every file in web/ has to stay
# within it, and the number is read from the source so the two cannot drift.
httpsrc = open(os.path.join(HERE, "src", "http.c"), encoding="utf-8").read()
mb = re.search(r"^#define STATIC_MAX \((\d+)UL \* (\d+) \* (\d+)\)", httpsrc, re.M)
largest = (0, "")
if not mb:
    problems.append("could not read STATIC_MAX from src/http.c")
else:
    cap = int(mb.group(1)) * int(mb.group(2)) * int(mb.group(3))
    for f in sorted(on_disk):
        size = os.path.getsize(os.path.join(HERE, "web", f))
        largest = max(largest, (size, f))
        if size > cap:
            problems.append(f"web/{f} is {size} bytes, more than the {cap} confd serves "
                            f"(STATIC_MAX in src/http.c): it would refuse it")

# The page and the daemon each hold the upload ceiling, and a page that allows
# more than the daemon takes sends the whole file to be told 413.
conf_h = open(os.path.join(HERE, "src", "confd.h"), encoding="utf-8").read()
mc = re.search(r"#define\s+UPLOAD_MAX\s+\((\d+)u\s*\*\s*(\d+)u\s*\*\s*(\d+)u\)", conf_h)
mj = re.search(r"const UPLOAD_MAX = (\d+) \* (\d+) \* (\d+);",
               open(os.path.join(HERE, "web", "validate.js"), encoding="utf-8").read())
if not mc or not mj:
    problems.append("could not read UPLOAD_MAX from src/confd.h or web/validate.js")
elif [int(x) for x in mc.groups()] != [int(x) for x in mj.groups()]:
    problems.append(f"UPLOAD_MAX differs: src/confd.h {mc.groups()}, web/validate.js {mj.groups()}")

if problems:
    for p in problems:
        print(f"  {p}")
    print(f"\n{len(problems)} problem(s)")
    sys.exit(1)

print(f"assets consistent: {len(table_files)} files, {len(table_urls)} urls"
      + (f", largest web/{largest[1]} {largest[0]} bytes, at most {cap}" if mb else ""))
