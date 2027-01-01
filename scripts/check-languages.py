#!/usr/bin/env python3
"""Check optional dictionaries, or write a translator's template to stdout."""
import argparse
import ast
from html.parser import HTMLParser
import json
from pathlib import Path
import re
import sys

ROOT = Path(__file__).resolve().parents[1]
WEB = ROOT / "web"
messages = {}
inline = set()


def add(key, text):
    if not text:
        return
    if key in messages and messages[key] != text:
        sys.exit(f"{key}: different English fallbacks: {messages[key]!r}, {text!r}")
    messages[key] = text


class Page(HTMLParser):
    def __init__(self):
        super().__init__()
        self.stack = []

    def handle_starttag(self, tag, attrs):
        attrs = dict(attrs)
        for name in ("title", "aria-label", "placeholder", "alt"):
            key = attrs.get("data-i18n-" + name)
            if key:
                add(key, attrs[name])
        if self.stack:
            parent = self.stack[-1]
            parent[2] += "{" + str(parent[3]) + "}"
            parent[3] += 1
        if tag not in "area base br col embed hr img input link meta param source track wbr".split():
            self.stack.append([tag, attrs.get("data-i18n"), "", 0])

    def handle_data(self, text):
        if self.stack:
            self.stack[-1][2] += text

    def handle_endtag(self, tag):
        if not self.stack or self.stack[-1][0] != tag:
            return
        _, key, text, _ = self.stack.pop()
        if key:
            add(key, text.strip() if tag == "pre" else " ".join(text.split()))
            inline.add(key)


# Walk just the tagged templates, including nested messages. An expression
# supplies one slot. An English ending is grammar, not a value to translate.
def template(src, i):
    text = ""
    count = 0
    while src[i] != "`":
        if src[i] == "\\":
            text += {"n": "\n", "r": "\r", "t": "\t"}.get(src[i+1], src[i+1])
            i += 2
        elif src.startswith("${", i):
            i += 2
            start = i
            depth = 1
            while depth:
                if src[i] == "`":
                    _, i = template(src, i+1)
                    continue
                if src[i] in "'\"":
                    quote = src[i]
                    i += 1
                    while src[i] != quote:
                        i += 2 if src[i] == "\\" else 1
                elif src[i] == "{":
                    depth += 1
                elif src[i] == "}":
                    depth -= 1
                i += 1
            if not src.startswith("ending(", start):
                text += "{" + str(count) + "}"
                count += 1
        else:
            text += src[i]
            i += 1
    return text, i+1


def rows(name):
    lines = (ROOT / "schema" / name).read_text(encoding="utf-8").splitlines()
    return [s.split("\t") for s in lines if s and not s.startswith("#")][1:]


def collect():
    for path in sorted(WEB.glob("*.html")):
        Page().feed(path.read_text(encoding="utf-8"))
    for path in sorted(WEB.glob("*.js")):
        if path.name == "i18n.js":
            continue
        src = path.read_text(encoding="utf-8")
        for m in re.finditer(r"trText\('([^']+)'\)`", src):
            add(m[1], template(src, m.end())[0])
        if path.name == "mebrowser.js":
            # The generated table uses literal rows. Keep its vendor names intact.
            rows_src = src.split("const CLASSES = [", 1)[1].split("];", 1)[0]
            for class_id, _, title in ast.literal_eval("[" + rows_src + "]"):
                add(f"mib.class.{class_id}", title)

    # Same sentence boundaries and de-duplication as config.js splitHelp.
    def sentences(s):
        return list(filter(bool, re.split(r"(?<=[.!?])\s+(?=[A-Z`(0-9])", s)))

    def norm(s):
        return re.sub("[^a-z0-9]+", " ", s.lower()).strip()

    notes = {r[0]: r[5] for r in rows("settings.tsv")}
    for name, label, help_text, options, *_ in rows("meta.tsv"):
        prefix = f"field.{name}."
        add(prefix + "label", label)
        parts = sentences(help_text)
        if parts:
            add(prefix + "first", parts[0])
            add(prefix + "rest", " ".join(parts[1:]))
        seen = set(map(norm, parts))
        note = sentences(notes.pop(name, ""))
        add(prefix + "note", " ".join(s for s in note if norm(s) not in seen))
        for pair in filter(bool, options.split("|")):
            value, text = pair.split("=", 1)
            add(prefix + "option." + value, text)
    for name, text in notes.items():
        add(f"field.{name}.note", text)


def unique(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            sys.exit(f"duplicate key: {key}")
        result[key] = value
    return result


def read(path):
    return json.loads(path.read_text(encoding="utf-8"), object_pairs_hook=unique)


def check(code):
    path = WEB / f"lang-{code}.json"
    data = read(path)
    errors = []
    missing = messages.keys() - data.keys()
    for key, value in data.items():
        if key not in messages:
            errors.append(f"{key}: unknown key")
            continue
        if isinstance(value, dict):
            if "other" not in value or value.keys() - set("zero one two few many other".split()):
                errors.append(f"{key}: invalid plural forms")
            forms = value.values()
        else:
            forms = [value]
        expected = re.findall(r"\{\d+\}", messages[key])
        for form in forms:
            if not isinstance(form, str) or not form.strip():
                errors.append(f"{key}: empty or invalid translation")
                continue
            actual = re.findall(r"\{[^{}]*\}", form)
            if sorted(actual) != sorted(expected):
                errors.append(f"{key}: expected {expected}, found {actual}")
            elif key in inline and actual != expected:
                errors.append(f"{key}: keep inline elements in document order")
            # Keep numeric option labels consistent with the value sent to the device.
            if ".option." in key and re.match(r"^\d+\s+—", messages[key]):
                number = key.rsplit(".", 1)[1]
                if not re.search(rf"(?<!\d){number}(?!\d)", form):
                    errors.append(f"{key}: option must identify value {number}")
            if code == "ru" and re.search("[Ёё]", form):
                errors.append(f"{key}: use е")
    if args.strict == code:
        errors.extend(f"{k}: missing translation" for k in sorted(missing))
    print(f"{code}: {len(messages)-len(missing)}/{len(messages)} messages, {len(errors)} errors")
    if errors:
        sys.exit("\n".join(errors))


parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("--template", action="store_true")
parser.add_argument("--strict", metavar="CODE", help="also fail on missing translations")
args = parser.parse_args()
collect()
if args.template:
    print(json.dumps(messages, indent=2, ensure_ascii=False))
else:
    codes = set()
    for entry in read(WEB / "languages.json"):
        code = entry["code"]
        if not re.fullmatch("[a-z]{2,3}(-[a-z]{2})?", code) or code in codes or not entry["name"].strip():
            sys.exit(f"invalid or duplicate language: {code}")
        codes.add(code)
        if code != "en":
            check(code)
    if "en" not in codes or (args.strict and args.strict not in codes):
        sys.exit("unregistered language")
    for path in WEB.glob("lang-*.json"):
        if path.stem[5:] not in codes:
            sys.exit(f"{path}: unregistered dictionary")
