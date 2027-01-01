# Translating the web UI

English is the page as it was written. It is the default even when the
browser asks for another language. The picker is on the sign-in page,
beside the theme button once signed in, and inside a modal dialog while
the header is out of reach.

## Adding a language

Two files under `web/` are enough. Use UTF-8. For example, to try German,
add this entry to the array in [languages.json](../web/languages.json),
after the others, with a comma between entries.

```json
{"code":"de","name":"Deutsch","builtin":false}
```

Use the name a speaker would look for and a lowercase language code of two
or three letters, optionally followed by a hyphen and a two-letter region.
Keep the built-in English entry. Create `web/lang-de.json`.

```json
{
  "nav.status": "Status",
  "nav.config": "Einstellungen",
  "common.language": "Sprache",
  "config.days": {"one": "{0} Tag", "other": "{0} Tage"}
}
```

With an i18n-capable daemon installed, run `make check assets` and use the
new asset bundle. There is no C or JavaScript change and no daemon rebuild
for a new dictionary. Replace both parts when upgrading an older daemon.
The example leaves everything else in English. For the full set of
keys and the English text of each, run the following from the checkout.

```sh
python3 scripts/check-languages.py --template > /tmp/odi-messages.json
```

Copy the entries you want into the dictionary and translate the values.
Keep the keys. Leave out an unfinished entry so the current English comes
through. The template is a working file for the translator. It does not go
in the image.

* Keep every numbered slot, including repeated ones. In a JavaScript
  message, `{0}` is the first value, `{1}` the second and so on. They can
  move. In HTML the slots stand for inline elements such as a link or
  an input. Keep those in order. The text on the link has its own key.
  The checker rejects reordered elements. At runtime the surrounding text
  falls back to English if their order changes. Rephrase around the fixed
  elements so focus, input state and event handlers stay intact.
* Keep the numeric identifier in an option such as `0 — off`. The checker
  verifies that the value is present. Check the meaning of each option
  against the template, especially adjacent on/off entries.
* For a count in slot zero, a value can be an object with whole sentences
  under `one`, `few`, `many`, etc. Always supply `other`. The browser's
  `Intl.PluralRules` chooses the form. Keep the slots in every form.
* Keep paragraph breaks (`\n\n`) in questions and warnings. Preserve which
  partition will be overwritten, what goes offline, how long a trial lasts
  and how to get back. Check the laser warning against the English.
* Use plain text. Keep commands, paths, key names, addresses, units and
  values as written. A translated option is a label. Its value still goes
  to the device exactly as before. Keep secrets out of the files. A browser
  can fetch them before signing in.

## Checking a translation

```sh
make check
python3 scripts/check-languages.py --strict ru
```

Substitute your code for `ru`. The first checks the registry, filenames,
duplicate and unknown keys, plural forms and slots. It counts missing
translations but lets a new English message ship. The second fails on a
missing translation for the chosen language too. A full count says every
known key has a value. Read the result in context as well.

## Adding words to the page

Choose a short, stable key for the meaning, grouped by the part of the
page. Reuse a key only where the wording and meaning are the same. Keep
the key when correcting the English. The fallback stays at the call site.

```html
<button data-i18n="page.cancel">Cancel</button>
```

For a tooltip use `title="..."` with `data-i18n-title="..."`. There are
equivalents for `placeholder`, `aria-label` and `alt`. Mark the element that
owns the text. Leave user data, log lines and command output alone.

```js
import { trText, setText } from './i18n.js';

setText(button, trText('save.save')`Save`);
setText(label, trText('config.days')`${days} days`);
```

Use the literal single-quoted key and tagged template shown above so the
checker can find them. Pass the whole message to `el`, `setText`,
`textNode` or `setAttr`. Converting it to a string early freezes the current
language. Use `phrase(() => ...)` for a derived display string and `joined`
for a list of messages. In particular, keep nested arguments as messages.
Avoid building a sentence by changing the case of another message. Give
the whole alternative a key if the wording depends on context.
Use `messageError` and `errorText` for a translated exception. Native
Error messages alone would lose the binding. Keep CSS and protocol data
out of all translated strings. An `ending(...)` in a template is for an existing
English inflection only. Translators get the count and choose complete
forms. Keep translated text out of comparisons that decide what to send.

The checker also reads the schema. For example, `field.GPON_SN.label` is
the label of `GPON_SN`. Help comes from `meta.tsv` and `settings.tsv` as
`first`, `rest` and `note`, following `splitHelp` in `config.js`. An
`option.<value>` entry names one choice. `mib.class.<id>` translates the
description from the generated class list. The id, table name and official
English search term stay available. Leave the generated list intact.

## How it works

The two pages import [i18n.js](../web/i18n.js) and read the registry once.
Only a selection or a saved choice fetches a dictionary. The browser checks
the code against the registry before constructing a path. It stores just
the code in `odi-language` in localStorage. Choosing Default removes it.
With storage blocked the choice lasts for the page. A missing registry
leaves the picker hidden and preserves the preference. A saved code
absent from a valid registry is discarded. If a dictionary is unavailable,
times out or fails to parse, the page and its lang attribute use English.
The pickers still show the preference, so choosing Default clears it.
Opening the next page retries once. There is no background retry. A late
response cannot override a newer selection. A bad entry falls back at
that message.

The module keeps the English and the arguments with the text node or
attribute in a WeakMap. Changing language walks the current page once
and updates the bound text and `html.lang`. The controls stay in place.
New rows use the same bindings, including rows kept by `reconcile` between
polls. No language timer or configuration request is involved.

The flat filenames follow the existing asset layout. The build, smoke
test, preview and local override use `scripts/language-files.sh` to write
the dictionary part of the asset table to `languages.list`. Run
`make check` to verify registration before packaging. Include this list
with the JSON files. The list is private to the daemon.

For a dictionary request the daemon reads the fixed list into its existing
file buffer. Only a matching dictionary basename from the list can reach
the normal static file handler. The request never supplies a filesystem
path. The same size limit and cache validation apply. The daemon does not
parse JSON. A missing list leaves English usable.

## Trying it without a stick

```sh
make confd assets
scripts/preview.sh
```

Open <http://127.0.0.1:18080/>. The usual [preview](BUILDING.md#looking-at-it-without-a-stick)
starts with the password gate. For the optional browser test give only
the disposable preview a fixture credential. Run this on an isolated
development host. The preview publishes its port.

```sh
docker exec odi-ui-preview sh -c 'echo admin:preview > /etc/config/confd.auth'
npm install --no-save playwright-core
node scripts/i18n-browser.mjs
docker stop odi-ui-preview
```

The test drives an installed Chrome. Set `BROWSER_CHANNEL=msedge` for Edge.
It uses the Russian dictionary, blocks external requests and intercepts
writes after login. It checks recovery on reload, delayed responses, an
open dialog, the same VLAN result across switches, form state, focus,
selection, timers and layout. The stress check compares DOM nodes and
listeners after garbage collection over 50 changes. This is a regression
check for retained objects, not a measurement of memory on the device. Screenshots go in `build/screenshots/`. Try a new
language by hand too, with an unsaved field and the setup dialog open.
Switch back to English and check the same controls.

## Using a local build in odi-oss

Run `make confd assets` here first. In a separate odi-oss v1.24.0 checkout
with the image prerequisites built, set `ui` to the absolute path of this
checkout and run the following.

```sh
ui=/absolute/path/to/odi-ui
CONFD_TAG= CONFD_BIN="$ui/build/confd" \
  CONFD_ASSETS="$ui/build/confd-assets.tar.gz" make releases
ls out/confd-assets/{i18n.js,languages.json,languages.list,lang-ru.json}
make image
```

On a clean odi-oss tree pass the same three variables to `make image-all`
instead. The empty tag selects the local binary. Use the archive here.
The [v1.24.0 checkout copy](https://github.com/AndreZiviani/odi-oss/blob/v1.24.0/src/fetch-releases.sh)
takes HTML, CSS and JavaScript only. The archive path also takes JSON.
The [image builder](https://github.com/AndreZiviani/odi-oss/blob/v1.24.0/image/build.sh)
places the files under `/etc/confd/`. Check the size of the resulting
`build/rootfs.img` against the target partition. The gzip size of the UI
archive alone cannot tell you whether the complete SquashFS fits.
