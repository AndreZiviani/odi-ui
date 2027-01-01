#!/bin/sh
# The dictionary part of the asset table travels with the web files.
# check-languages.py verifies that these basenames match languages.json.
export LC_ALL=C
for file in web/lang-*.json; do
    if [ -f "$file" ]; then printf '%s\n' "${file##*/}"; fi
done | sed -nE '/^lang-[a-z]{2,3}(-[a-z]{2})?\.json$/p'
