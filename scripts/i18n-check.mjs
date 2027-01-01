/* Run the real picker against a small page without a browser or an ONU. */
import assert from 'node:assert/strict';
import { errorText, messageError, trText, wireLanguage, setText, setAttr } from '../web/i18n.js';

const label = trText('nav.status')`Status`;
assert.equal(label, 'Status');

const option = class { constructor(text, value) { Object.assign(this, { text, value }); } };
globalThis.Option = option;
const requests = [];
const files = {};
globalThis.fetch = async (path, init) => {
  assert(!init.method || init.method === 'GET');
  requests.push(path);
  const value = files[path];
  if (typeof value === 'number') return { ok: false, status: value };
  if (value === 'network') throw new TypeError('offline');
  if (value === 'timeout') return new Promise((_, reject) => {
    init.signal.addEventListener('abort', () => reject(init.signal.reason));
  });
  return { ok: path in files, json: () => JSON.parse(files[path]) };
};
const stored = new Map();
globalThis.localStorage = {
  getItem: (k) => stored.get(k),
  setItem: (k, v) => stored.set(k, v),
  removeItem: (k) => stored.delete(k),
};

function page() {
  const title = { nodeType: 3, data: 'Status' };
  const tab = { childNodes: [title], children: [], lastChild: title, dataset: { i18n: 'nav.status' } };
  const button = {
    nodeType: 3, set textContent(s) { this.data = s; },
    setAttribute(k, v) { this[k] = v; }, getAttribute(k) { return this[k]; }, hasAttribute(k) { return k in this; },
  };
  const picker = {
    hidden: true, options: [], add(o) { this.options.push(o); },
    addEventListener(event, fn) { this[event] = fn; },
    select(code) { this.value = code; return this.change(); },
  };
  globalThis.document = {
    documentElement: { lang: 'en' },
    getElementById: () => picker,
    querySelectorAll: (s) => s === '[data-i18n]' ? [tab] : [],
    createTreeWalker() {
      const nodes = [title, button];
      return { nextNode: () => nodes.shift() };
    },
  };
  setText(button, trText('test.order')`From ${'A'} to ${'<b>{0}</b>'}`);
  setAttr(button, 'aria-label', trText('test.action')`Go`);
  return { title, button, picker };
}

assert.equal((await wireLanguageOnEmptyPage()).hidden, true);
async function wireLanguageOnEmptyPage() {
  const { picker } = page();
  await wireLanguage();
  return picker;
}

files['/languages.json'] = JSON.stringify([{ code: 'de', name: 'Deutsch' }, { code: '../x', name: 'X' }]);
files['/lang-de.json'] = JSON.stringify({
  'nav.status': 'Zustand', 'test.order': 'Nach {1} von {0}', 'test.action': 'Los',
  'test.count': { one: '{0} Tag', other: '{0} Tage' }, 'test.bad': '{1}',
});
stored.set('odi-language', '../x');
const { picker, title, button } = page();
await wireLanguage();
assert.equal(picker.options.length, 2);
assert.deepEqual(requests, ['/languages.json', '/languages.json']);
assert.equal(stored.size, 0);
await picker.select('de');
assert.equal(title.data, 'Zustand');
assert.equal(button.data, 'Nach <b>{0}</b> von A');
assert.equal(button['aria-label'], 'Los');
assert.equal(document.documentElement.lang, 'de');
assert.equal(stored.get('odi-language'), 'de');
assert.equal(String(trText('test.bad')`Keep ${42}`), 'Keep 42');
assert.equal(String(trText('test.absent')`Absent`), 'Absent');
for (const n of [1, 2]) {
  setText(button, trText('test.count')`${n} days`);
  assert.equal(button.data, n === 1 ? '1 Tag' : '2 Tage');
}
await picker.select('en');
assert.equal(title.data, 'Status');
assert.equal(button.data, '2 days');
assert.equal(button['aria-label'], 'Go');
assert.equal(stored.size, 0);
// A late response cannot undo a newer selection.
const pending = picker.select('de');
await picker.select('en');
await pending;
assert.equal(title.data, 'Status');
assert.equal(stored.size, 0);
stored.set('odi-language', 'de');
const restored = page();
await wireLanguage();
assert.equal(restored.title.data, 'Zustand');
await restored.picker.select('en');
// A failed fetch changes the page language, never the saved choice.
const good = files['/lang-de.json'];
for (const failure of [404, 500, 503, 'network', 'timeout', '{', 'null', '[]', '{}']) {
  stored.set('odi-language', 'de');
  const previous = requests.length;
  files['/lang-de.json'] = failure;
  const fallback = page();
  const timer = globalThis.setTimeout;
  if (failure === 'timeout') globalThis.setTimeout = (fn) => timer(fn, 0);
  try { await wireLanguage(); } finally { globalThis.setTimeout = timer; }
  assert.equal(document.documentElement.lang, 'en');
  assert.equal(fallback.title.data, 'Status');
  assert.equal(stored.get('odi-language'), 'de', String(failure));
  assert.equal(fallback.picker.value, 'de');
  assert.equal(requests.length, previous + 2);
  files['/lang-de.json'] = good;
  const retry = page();
  await wireLanguage();
  assert.equal(retry.title.data, 'Zustand');
  await retry.picker.select('en');
  assert.equal(stored.size, 0);
}
files['/lang-de.json'] = 503;
await restored.picker.select('de');
assert.equal(stored.get('odi-language'), 'de');
await restored.picker.select('en');
assert.equal(stored.size, 0);
files['/lang-de.json'] = good;
// Bind once, then switch without fetching the VLAN state again.
document.addEventListener = () => {};
document.querySelector = () => ({ addEventListener() {} });
const { inForce } = await import('../web/delivery.js');
const r = { manual: 'applied: vid 10 pri 0', outer: 'not applied: no service of the line carries it', waits: [] };
const V = { VLAN_CFG_TYPE: '1', VLAN_MANU_MODE: '1', VLAN_MANU_OUTER_VID: '20' };
const english = 'The outer VLAN is not added: the OLT set up no service on VLAN 20. Meanwhile: the stick adds VLAN 10 with priority 0.';
const translated = 'Внешний VLAN не добавлен: OLT не настроил сервис на VLAN 20. При этом модуль добавляет VLAN 10 с приоритетом 0.';
files['/languages.json'] = '[{"code":"ru","name":"Русский"}]';
files['/lang-ru.json'] = JSON.stringify({
  'delivery.untagged': 'без тега', 'flow.dropped': 'отброшено',
  'test.error': 'Ошибка {0}',
  'delivery.theOuterVlanIsNot': 'Внешний VLAN не добавлен: {0}{1}',
  'delivery.theOltSetUpNo': 'OLT не настроил сервис на VLAN {0}.',
  'delivery.meanwhileTagged': ' При этом модуль добавляет VLAN {0} с приоритетом {1}.',
  'delivery.theStickStillDoesWhat': 'По-прежнему. {0}',
  'delivery.theStickAddsVlanWith': 'Модуль добавляет VLAN {0} с приоритетом {1}.',
});
const vlan = page();
await wireLanguage();
setText(vlan.button, inForce(r, V).text);
setText(vlan.title, inForce(r, { ...V, VLAN_MANU_OUTER_VID: '' }).text);
const { ruleWords } = await import('../web/services.js');
const rule = ruleWords({ attrs: [
  ['filter outer', 'PRI 15'], ['filter inner', 'PRI 15'], ['treatment outer', 'RemoveTags 3'],
] });
setAttr(vlan.button, 'title', rule);
const failure = messageError(trText('test.error')`Error ${17}`);
setAttr(vlan.button, 'aria-label', errorText(failure));
const start = requests.length;
for (const code of ['en', 'ru', 'en', 'ru']) {
  await vlan.picker.select(code);
  assert.equal(vlan.button.title, code === 'ru' ? 'без тега → отброшено' : 'untagged → dropped');
  assert.equal(vlan.button['aria-label'], code === 'ru' ? 'Ошибка 17' : 'Error 17');
  assert.equal(vlan.button.data, code === 'ru' ? translated : english);
  assert.equal(vlan.title.data, code === 'ru'
    ? 'По-прежнему. Модуль добавляет VLAN 10 с приоритетом 0.'
    : 'The stick still does what was set before. The stick adds VLAN 10 with priority 0.');
}
assert.deepEqual(requests.slice(start), ['/lang-ru.json', '/lang-ru.json']);
await vlan.picker.select('en');
files['/languages.json'] = '[{"code":"de","name":"Deutsch"}]';
Object.defineProperty(globalThis, 'localStorage', { get() { throw Error('blocked'); } });
const blocked = await wireLanguageOnEmptyPage();
await blocked.select('de');
assert.equal(document.documentElement.lang, 'de');
for (const invalid of ['{', 'null', '[]', '{}', undefined]) {
  if (invalid) files['/lang-de.json'] = invalid;
  else delete files['/lang-de.json'];
  await blocked.select('de');
  assert.equal(document.documentElement.lang, 'en');
}
files['/languages.json'] = '{';
assert.equal((await wireLanguageOnEmptyPage()).hidden, true);
console.log('Language picker, fallback, retry, VLAN, OMCI, errors, parameters and plurals ok');
