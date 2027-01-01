/*
 * Bind text, not views. Keep the arguments with the text node so a language
 * change needs no new device data and does not run the renderer again.
 * Detached rows and their arguments are collectible together.
 */
const storageKey = 'odi-language';
const bindings = new WeakMap();
let dictionary = {};
let plural;
let generation = 0;

const slots = (s) => (s.match(/\{\d+\}/g) || []).sort().join();
function translated(key, fallback, args) {
  let text = Object.prototype.hasOwnProperty.call(dictionary, key) && dictionary[key];
  if (text && typeof text === 'object' && plural) {
    text = text[plural.select(Number(args[0]))] || text.other;
  }
  if (typeof text !== 'string' || !text.trim() || slots(text) !== slots(fallback)) return fallback;
  return text;
}

class Message {
  constructor(render) { this.render = render; }
  toString() { return String(this.render()); }
}

function phrase(render) {
  return typeof document === 'undefined' || !document.createTreeWalker ? render() : new Message(render);
}

function message(key, fallback, ...args) {
  return phrase(() => translated(key, fallback, args).replace(/\{(\d+)\}/g, (_, i) => String(args[i])));
}

/* trText('area.meaning')`English with ${value}` keeps the English at the call
   site. A dictionary can move {0}, {1}, etc. Values are never parsed. */
function trText(key) {
  return (parts, ...values) => {
    const args = [];
    let fallback = parts[0];
    values.forEach((value, i) => {
      fallback += value instanceof Ending ? value.text : '{' + args.length + '}';
      if (!(value instanceof Ending)) args.push(value);
      fallback += parts[i + 1];
    });
    return message(key, fallback, ...args);
  };
}

/* A grammatical ending in an existing English template belongs only
   to its fallback. A translator supplies complete plural forms. */
class Ending {
  constructor(text) { this.text = text; }
}
const ending = (text) => new Ending(text);

// Error converts its message to a string. Keep the display value too.
function messageError(value) {
  return Object.assign(new Error(value), { display: value });
}

function errorText(error) {
  return error?.display ?? String(error?.message || error);
}

function joined(items, sep = '') {
  return items.some(Boolean) ? phrase(() => items.join(sep)) : '';
}

function bind(node, prop, value) {
  let map = bindings.get(node);
  if (!(value instanceof Message)) {
    if (map) map.delete(prop);
    return;
  }
  if (!map) bindings.set(node, map = new Map());
  map.set(prop, value);
}

function setText(node, value) {
  const s = value instanceof Message ? String(value) : value;
  if (node.textContent !== s || node.childElementCount) node.textContent = s;
  const text = node.nodeType === 3 ? node : node.firstChild;
  if (text) bind(text, '', value);
}

function setTitle(value) {
  document.title = String(value);
  const title = document.querySelector('title');
  if (title?.firstChild) bind(title.firstChild, '', value);
}

function textNode(value) {
  const node = document.createTextNode(String(value));
  bind(node, '', value);
  return node;
}

function setAttr(node, name, value) {
  if (name === 'title' || name === 'placeholder') {
    if (node[name] !== String(value)) node[name] = String(value);
  } else node.setAttribute(name, String(value));
  bind(node, name, value);
}

/* When dom.js keeps an old node, keep the NEW message, even if the
   translations happen to read the same in the current language. */
function bound(node, name = '') {
  return bindings.get(node)?.get(name) ?? (name ? node[name] : node.textContent);
}

/* Inline markup is a slot in a static sentence. Only the text between
   slots changes. The original controls, links and emphasis stay put. */
function bindPage() {
  for (const attr of ['title', 'placeholder', 'aria-label', 'alt']) {
    for (const node of document.querySelectorAll('[data-i18n-' + attr + ']')) {
      bind(node, attr, message(node.getAttribute('data-i18n-' + attr), node.getAttribute(attr)));
    }
  }
  for (const node of document.querySelectorAll('[data-i18n]')) {
    const key = node.dataset.i18n;
    const gaps = [''];
    for (const child of node.childNodes) {
      if (child.nodeType === 1) gaps.push('');
      else if (child.nodeType === 3) gaps[gaps.length - 1] += child.data;
    }
    const fallback = gaps.map((s, i) => (i ? '{' + (i - 1) + '}' : '') + s).join('');
    const children = [...node.children];
    gaps.forEach((s, i) => {
      const next = children[i] || null;
      let part = next ? next.previousSibling : node.lastChild;
      if (!part || part.nodeType !== 3) {
        part = document.createTextNode('');
        node.insertBefore(part, next);
      }
      bind(part, '', phrase(() => {
        const text = translated(key, fallback, []);
        if (text === fallback || String(text.match(/\{\d+\}/g)) !== String(fallback.match(/\{\d+\}/g))) return s;
        return text.split(/\{\d+\}/)[i];
      }));
    });
  }
}

function paint(code, data) {
  dictionary = data;
  plural = null;
  try { plural = new Intl.PluralRules(code); } catch (e) { /* English fallback */ }
  document.documentElement.lang = code;
  const walk = document.createTreeWalker(document.documentElement, 5); // elements and text
  for (let n = walk.nextNode(); n; n = walk.nextNode()) {
    const map = bindings.get(n);
    if (!map) continue;
    for (const [attr, value] of map) {
      const s = String(value);
      if (attr) {
        if (n.hasAttribute(attr) && n.getAttribute(attr) !== s) n.setAttribute(attr, s);
      } else if (n.data !== s) n.data = s;
    }
  }
}

async function resource(path) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  try {
    const r = await fetch(path, { signal: controller.signal });
    if (r.ok) return await r.json();
  } catch (e) { /* Optional, including on an older image. */ }
  finally { clearTimeout(timer); }
}

async function wireLanguage() {
  const picker = document.getElementById?.('language');
  if (!picker || !document.createTreeWalker) return;
  bindPage();
  const list = await resource('/languages.json');
  if (!Array.isArray(list)) return;
  const codes = new Set(['en']);
  picker.add(new Option('Default (English)', 'en'));
  for (const entry of list) {
    if (!entry || typeof entry.code !== 'string' || !/^[a-z]{2,3}(-[a-z]{2})?$/.test(entry.code)
        || codes.has(entry.code) || typeof entry.name !== 'string' || !entry.name.trim()) continue;
    codes.add(entry.code);
    picker.add(new Option(entry.name, entry.code));
  }
  // showModal makes the header inert. Keep the same choice available in
  // the dialog, after the existing buttons so initial focus is unchanged.
  const controls = [picker];
  picker.hidden = codes.size < 2;
  if (!picker.hidden) for (const dialog of document.querySelectorAll('dialog')) {
    const copy = picker.cloneNode(true);
    copy.removeAttribute('id');
    copy.className = 'dialog-language';
    setAttr(copy, 'aria-label', trText('common.language')`Language`);
    dialog.append(copy);
    controls.push(copy);
  }
  async function choose(code) {
    const id = ++generation;
    const preferred = codes.has(code) ? code : 'en';
    // The controls represent the preference, even during a failed load.
    // Default must still be selectable to clear it.
    for (const control of controls) control.value = preferred;
    try {
      if (preferred === 'en') localStorage.removeItem(storageKey);
      else localStorage.setItem(storageKey, preferred);
    } catch (e) { /* Page only, like the theme. */ }
    if (preferred === 'en') return paint('en', {});
    const data = await resource('/lang-' + preferred + '.json');
    if (id !== generation) return;
    if (data && typeof data === 'object' && !Array.isArray(data)
        && Object.values(data).some((v) => typeof v === 'string' || (v && typeof v.other === 'string'))) {
      paint(preferred, data);
    } else paint('en', {});
  }
  for (const control of controls) control.addEventListener('change', () => choose(control.value));
  let saved;
  try { saved = localStorage.getItem(storageKey); } catch (e) { /* English */ }
  if (saved) await choose(saved);
}

export { messageError, errorText, ending, joined, setTitle, trText, message, phrase, setText, textNode, setAttr, bound, wireLanguage };
