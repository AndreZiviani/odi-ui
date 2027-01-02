/*
 * The Settings page of simple mode: what an ISP or an old router hands over,
 * the internet VLAN, and the address and password of the stick, on one page
 * with one Save. It holds no rule and no write of its own: the fields and what
 * they write are the ones of the wizard (FIELDS, planChanges), the save is the
 * one of Config (saveValues, which tries a new ISP login or address first), and
 * the password change is the one of System, Access (wireSettings).
 *
 * A save writes only what was changed here. An empty field keeps what is
 * stored, and a set-up this page cannot show is left alone.
 */
import { $, el, reconcile, ask } from './dom.js';
import { S, EDITS, imageAware, identityReported, settingOf } from './state.js';
import { LOGIN_KEYS } from './identitytrial.js';
import { valueProblem, passwordProblem, snFromHex } from './validate.js';
import { saveValues, setIdentitySwitch, applyOmci, omciCost } from './save.js';
import { waitingRisk } from './delivery.js';
import {
  FIELDS, VLAN_CHOICES, initForm, planChanges, identityWrite, ploamParse, vidProblem, field, makeInput, secretHint,
} from './wizard.js';

const MODEL = FIELDS.filter((x) => x.model);
const ADDRESS = [
  { id: 'ip', key: 'LAN_IP_ADDR', label: 'Management address', hint: 'Where this page answers.' },
  { id: 'mask', key: 'LAN_SUBNET', label: 'Management netmask' },
];
/* The subtabs, and the fields on each. */
const TABS = {
  line: ['sn', 'ploam', 'loid', 'loidpw', 'mac', ...MODEL.map((x) => x.id)],
  vlan: ['vlan', 'vid'],
  stick: ['ip', 'mask', 'user', 'cur', 'pass', 'pass2'],
};
const tabOf = (id) => Object.keys(TABS).find((t) => TABS[t].includes(id));

const NOT_SENT = 'These are stored but are NOT being sent to your ISP: the stick reports the image defaults.';

/* The credential write of System, Access, handed in by app.js. */
let ACCOUNT = null;
function wireSettings(account) { ACCOUNT = account; }

/* What was typed and is not stored yet, by field id. */
let T = {};
/* Why the last Save was refused, by field id. */
let WHY = {};
let BUSY = false;
let SAVED = false;
/* A save that takes more than one step waits for the next: 'login' or 'net'. */
let NEXT = null;
/* The parts of the page a keystroke repaints. */
let UI = null;

function resetSettings() { BAR = null; T = {}; WHY = {}; BUSY = false; SAVED = false; NEXT = null; UI = null; }

/* The form as the stick holds it. */
function storedForm(V) {
  const f = initForm(V);
  for (const { id, key } of [...FIELDS, ...ADDRESS]) if (!(id in f)) f[id] = V[key] || '';
  /* The serial as a label has it, where the stored digits are one. */
  f.sn = snFromHex(f.sn) || f.sn;
  return { ...f, user: S.FW.authuser || '', pass: '', pass2: '', cur: '' };
}

/* What a save of `typed` would write: the line settings, and the address. The
   VLAN is left out unless the answer on this page changed. */
function plan(typed, V = S.VALUES) {
  const held = storedForm(V);
  const f = { ...held, ...typed };
  if (held.vlan === 'keep' || (f.vlan === held.vlan && (f.vlan !== 'stick' || f.vid === held.vid))) f.vlan = undefined;
  /* Shown in another form is not changed. */
  if (f.sn === held.sn) f.sn = '';
  return {
    pairs: planChanges(f, V).pairs,
    net: ADDRESS.filter(({ id }) => f[id] !== '' && f[id] !== held[id]).map(({ id, key }) => [key, f[id]]),
  };
}

const idOf = (key) => (key === 'VLAN_MANU_TAG_VID' ? 'vid' : ([...FIELDS, ...ADDRESS].find((x) => x.key === key) || {}).id);

/* Why a save is not possible, by field id. */
function problems() {
  const out = {};
  const { pairs, net } = plan(T);
  const ctx = { get: (k) => (Object.fromEntries([...pairs, ...net])[k] ?? S.VALUES[k]) };
  for (const [key, v] of [...pairs, ...net]) {
    const row = S.SCHEMA.find((r) => r.name === key);
    const why = idOf(key) && row && valueProblem(row, v, ctx);
    if (why) out[idOf(key)] = why;
  }
  const f = { ...storedForm(S.VALUES), ...T };
  const ploam = ploamParse(f.ploam).error;
  if (ploam) out.ploam = ploam;
  const changed = plan(T).pairs.some(([k]) => k.startsWith('VLAN_'));
  if (f.vlan === 'stick' && (changed || 'vid' in T) && vidProblem(f.vid)) out.vid = vidProblem(f.vid);
  if (passwordTyped()) {
    const why = passwordProblem(f.user, f.pass, f.pass2);
    if (why) out.pass2 = why;
  }
  return out;
}

const switchOff = () => identityReported() === false;
/* A new user name alone is a change too: it needs the password with it. */
const passwordTyped = () => Boolean(T.pass || T.pass2 || (T.user !== undefined && T.user !== (S.FW.authuser || '')));
const modelStored = () => MODEL.some(({ key }) => S.VALUES[key]);
const writesModel = (pairs) => pairs.some(([k]) => MODEL.some((x) => x.key === k));

/* Sending applies what the store holds, so the question names the values and
   says that anything waiting goes along. */
async function sendQuestion() {
  const sent = [...MODEL.map((x) => [x.label, S.VALUES[x.key]]), ['OMCC version', S.VALUES.OMCC_VER]]
    .filter(([, v]) => v).map(([label, v]) => `${label}: ${v}`).join(', ');
  return [
    'Send the stored details of the old router?',
    `Your ISP is then told these, and the internet drops for a moment. ${sent}.`,
    'The stick also applies anything else saved earlier and not applied yet.',
    await waitingRisk([], ''),
  ].filter(Boolean).join('\n\n');
}

/* What a Save does to the line, said before it is pressed. */
function effects() {
  const { pairs, net } = plan(T);
  const turnsOn = writesModel(pairs) && switchOff();
  const said = [];
  if (turnsOn) said.push('Saving turns on sending the old router details to your ISP.');
  if (turnsOn || omciCost(pairs.map(([k]) => k), S.VALUES, Object.fromEntries(pairs)) === 'internet') {
    said.push('Saving drops the internet for a moment.');
  }
  if (pairs.some(([k]) => k === 'ELAN_MAC_ADDR')) said.push('The new MAC address takes effect after a restart.');
  if (net.length) said.push('A new address is tried on its own, after anything else.');
  return said.join(' ');
}

/* The parts of a save, in the order they are made: what needs no watching, the
   ISP login (tried first, and it runs alone), and the address (the page moves
   with it, so it is last). */
function steps() {
  const { pairs, net } = plan(T);
  const isLogin = ([k]) => imageAware() && (LOGIN_KEYS.includes(k) || LOGIN_KEYS.includes((settingOf(k) || {}).pair));
  return [
    { name: 'rest', pairs: pairs.filter((p) => !isLogin(p)) },
    { name: 'login', pairs: pairs.filter(isLogin) },
    { name: 'net', pairs: net },
  ].filter((x) => x.pairs.length);
}

const NAMES = {
  sn: 'serial number', ploam: 'PLOAM password', loid: 'LOID', loidpw: 'LOID password', mac: 'MAC address',
  vlan: 'internet VLAN', vid: 'internet VLAN', ip: 'address', mask: 'address', pass: 'password', pass2: 'password',
};
const nameOf = (id) => NAMES[id] || (MODEL.some((x) => x.id === id) ? 'old router model' : null);

/* The fields a Save would act on. */
function changed() {
  const { pairs, net } = plan(T);
  const ids = [...pairs, ...net].map(([k]) => (k.startsWith('VLAN_') ? 'vlan' : idOf(k)));
  if (T.ploam) ids.push('ploam');
  if (passwordTyped()) ids.push('pass');
  return [...new Set(ids.map(nameOf).filter(Boolean))];
}

/* A subtab says that something on it is not saved, or was refused. */
function markTabs() {
  const { pairs, net } = plan(T);
  const dirty = new Set([...pairs, ...net].map(([k]) => tabOf(k.startsWith('VLAN_') ? 'vlan' : idOf(k))));
  if (T.ploam) dirty.add('line');
  if (passwordTyped()) dirty.add('stick');
  const bad = new Set(Object.keys(WHY).map(tabOf));
  for (const t of Object.keys(TABS)) {
    const b = $('#st-settings-' + t);
    b.dataset.mark = bad.has(t) ? 'bad' : dirty.has(t) ? 'dirty' : '';
  }
}

const ONE_MORE = { login: ['now the new ISP login', 'Save the ISP login'], net: ['now the new address', 'Change the address'] };

function paint() {
  if (!UI) return;
  const what = changed();
  /* Only while that step is what the next Save writes. */
  const more = NEXT && (steps()[0] || {}).name === NEXT ? ONE_MORE[NEXT] : null;
  UI.words.textContent = more ? 'Saved so far. One more step: ' + more[0] + '.'
    : what.length ? 'Changed: ' + what.join(', ') + '.' : '';
  UI.effects.textContent = effects();
  UI.effects.hidden = !UI.effects.textContent;
  UI.save.textContent = more ? more[1] : 'Save';
  UI.save.hidden = UI.discard.hidden = !what.length && !BUSY;
  UI.close.hidden = Boolean(what.length) || BUSY;
  paintPending();
  $('#simple-bar').hidden = !what.length && !BUSY && !textOf(UI.out) && !textOf(UI.pwOut);
  markTabs();
}
const textOf = (n) => n.textContent.trim();
/* Edits of Config are saved there, not by the bar of this page. */
function paintPending() { $('#simple-pending').hidden = !EDITS.size; }
/* Whether something typed here is not saved, for the question on leaving. */
const settingsPending = () => changed().length > 0;

function input(x, f, opts) {
  const i = makeInput(f[x.id], (v) => {
    const sn = x.id === 'sn' ? snFromHex(v) : null;
    if (sn) i.value = sn;
    T[x.id] = sn || (opts && opts.secret ? v : v.trim());
    delete WHY[x.id];
    UI.msg[x.id].textContent = '';
    paint();
  }, opts);
  return i;
}

/* How wide a field has to be for what goes in it. */
const SHORT = ['vid', 'product'];
const WIDE = ['hwver', 'sw1', 'sw2', 'model'];

function row(x, f, opts) {
  const r = field('simple-' + x.id, x.label, input(x, f, opts), x.hint);
  if (!WIDE.includes(x.id)) r.wrap.className += SHORT.includes(x.id) ? ' w-s' : ' w-m';
  UI.msg[x.id] = r.msg;
  r.msg.textContent = WHY[x.id] || '';
  return r.wrap;
}

/* A secret field with its Show button inside. */
function secret(x, f, opts) {
  const wrap = row(x, f, { secret: true, ...opts });
  const i = wrap.children[1];
  const box = el('span', 'reveal');
  const b = el('button', 'quiet', 'Show');
  b.type = 'button';
  b.onclick = () => {
    i.type = i.type === 'password' ? 'text' : 'password';
    b.textContent = i.type === 'password' ? 'Show' : 'Hide';
  };
  i.replaceWith(box);
  box.append(i, b);
  return wrap;
}

const pair = (a, b) => {
  const d = el('div', 'simple-pair');
  d.append(a, b);
  return d;
};

function section(title, ...nodes) {
  const s = el('section', 'block');
  s.append(el('h2', null, title), ...nodes);
  return s;
}

const link = (href, text) => {
  const a = el('a', null, text);
  a.href = href;
  return a;
};

const of = (id) => FIELDS.find((x) => x.id === id);

function loginSection(f) {
  return section('From your ISP or old router',
    el('p', 'help', 'Only what your ISP or old router gave you. An empty field keeps what is stored.'),
    row(of('sn'), f), secret(of('ploam'), f, { placeholder: secretHint('GPON_PLOAM_PASSWD') }),
    pair(row(of('loid'), f), secret(of('loidpw'), f, { placeholder: secretHint('LOID_PASSWD') })), row(of('mac'), f));
}

function modelSection(f) {
  const det = el('details', 'block');
  det.id = 'simple-model-block';
  det.open = modelStored() || MODEL.some(({ id }) => id in T);
  const head = el('summary');
  head.append(el('h2', null, 'Model of the old router'));
  det.append(head, el('p', 'help', 'Only if your ISP accepts the old router and no other. Saving any of these also turns on sending them.'));
  if (modelStored() && switchOff()) {
    const warn = el('div', 'callout warn', NOT_SENT + ' ');
    const b = el('button', null, 'Send them (the internet drops for a moment)');
    b.type = 'button';
    b.onclick = () => busy(async () => {
      if (!(await ask(await sendQuestion(), { action: 'Send them', danger: true }))) return;
      UI.out.textContent = '';
      if (await setIdentitySwitch(true, UI.out)) await applyOmci(UI.out, true, false, { raw: false });
      SAVED = true;
    });
    warn.append(b);
    det.append(warn);
  }
  det.append(pair(row(of('vendor'), f), row(of('model'), f)), row(of('hwver'), f),
    pair(row(of('sw1'), f), row(of('sw2'), f)), row(of('product'), f));
  return det;
}

function vlanSection(f) {
  if (storedForm(S.VALUES).vlan === 'keep') {
    const p = el('p', null, 'Set in Advanced. ');
    p.append(link('#config/vlan', 'See the VLAN setting'));
    return section('Internet VLAN', p);
  }
  const s = section('Internet VLAN');
  const vid = row({ id: 'vid', label: 'VLAN ID', hint: 'The number your ISP gave you, 1 to 4094.' }, f);
  vid.className += ' wiz-stick';
  vid.hidden = f.vlan !== 'stick';
  for (const [value, title, text] of VLAN_CHOICES) {
    const l = el('label', 'wiz-choice');
    const r = el('input');
    r.type = 'radio';
    r.name = 'simple-vlan';
    r.value = value;
    r.checked = f.vlan === value;
    r.onchange = () => { T.vlan = value; vid.hidden = value !== 'stick'; paint(); };
    l.append(r, el('strong', null, title), el('span', 'help', text));
    s.append(l);
  }
  s.append(vid);
  return s;
}

function stickSection(f) {
  const [ip, mask] = ADDRESS.map((x) => row(x, f));
  const fold = el('details', 'more');
  fold.id = 'simple-pwfold';
  fold.open = Boolean(f.pass || f.pass2 || f.cur || WHY.pass2);
  fold.append(el('summary', null, 'Change password'),
    row({ id: 'user', label: 'Username' }, f),
    secret({ id: 'cur', label: 'Current password' }, f),
    secret({ id: 'pass', label: 'New password' }, f, { placeholder: '4 to 128 characters' }),
    secret({ id: 'pass2', label: 'Again' }, f));
  return section('Address and password', pair(ip, mask), fold);
}

/* The save bar, as the one of Advanced: there once something changed, and for
   what the last Save answered. */
function makeBar() {
  const bar = $('#simple-bar');
  const button = (cls, id, text, onclick) => {
    const b = el('button', cls, text);
    b.type = 'button';
    b.id = id;
    b.onclick = onclick;
    return b;
  };
  const out = el('div');
  out.id = 'simple-out';
  const pwOut = el('div');
  const words = el('strong', 'simple-changed');
  const effectsLine = el('span', 'simple-effects');
  const discard = button(null, 'simple-discard', 'Discard', () => {
    T = {};
    WHY = {};
    NEXT = null;
    out.textContent = pwOut.textContent = '';
    render();
  });
  const saveButton = button('primary', 'simple-save', 'Save', () => busy(save));
  const close = button(null, 'simple-close', 'Close', () => {
    out.textContent = pwOut.textContent = '';
    paint();
  });
  const line = el('div', 'savebar-in');
  const acts = el('div', 'saveacts');
  acts.append(discard, saveButton, close);
  line.append(words, effectsLine, acts);
  const answers = el('div', 'simple-answers');
  answers.append(pwOut, out);
  bar.textContent = '';
  bar.append(line, answers);
  return { words, effects: effectsLine, save: saveButton, discard, close, out, pwOut };
}

let BAR = null;

/* The parts of the page that hold the fields. */
const PANES = ['#se-line', '#se-vlan', '#se-stick'];

function render() {
  const noteBox = $('#simple-note');
  $('#simple-line').hidden = !SAVED;
  /* A password saved on a safe-mode boot: confd keeps the default until the reboot. */
  const note = S.FW.defaultauth ? el('p', 'callout warn', S.FW.authsaved
    ? 'This is a safe-mode boot: the settings are shown again after a restart.'
    : 'The settings are kept back until this stick has a password of its own. ')
    : !Object.keys(S.VALUES).length ? el('p', 'lede', 'Reading the settings.') : null;
  $('#simple-tabs').hidden = Boolean(note);
  paintPending();
  if (note) {
    if (S.FW.defaultauth && !S.FW.authsaved) note.append(link('#system/access', 'Set a password'));
    UI = null;
    $('#simple-bar').hidden = true;
    for (const p of PANES) $(p).textContent = '';
    reconcile(noteBox, note);
    return;
  }
  noteBox.textContent = '';
  const f = { ...storedForm(S.VALUES), ...T };
  BAR = BAR || makeBar();
  UI = { msg: {}, ...BAR };
  UI.save.disabled = UI.discard.disabled = BUSY;
  const panes = [[loginSection(f), modelSection(f)], [vlanSection(f)], [stickSection(f)]];
  PANES.forEach((p, i) => {
    $(p).textContent = '';
    $(p).append(...panes[i]);
  });
  paint();
}

async function busy(run) {
  if (BUSY) return;
  BUSY = true;
  if (UI) { UI.save.disabled = UI.discard.disabled = true; paint(); }
  try {
    await run();
  } catch (e) {
    UI?.out.append(el('div', 'bad', String(e.message || e)));
  } finally { BUSY = false; render(); }
  /* A refused field must not stay under the save bar. */
  const [refused] = Object.keys(WHY);
  if (refused) $('#simple-' + refused).scrollIntoView?.({ block: 'center' });
}

async function save() {
  const out = UI.out;
  out.textContent = '';
  UI.pwOut.textContent = '';
  WHY = problems();
  if (Object.keys(WHY).length) {
    /* On to the first subtab with a refused field, if this one has none. */
    const bad = Object.keys(TABS).filter((t) => TABS[t].some((id) => WHY[id]));
    const on = location.hash.split('/')[1] || 'line';
    if (bad.length && !bad.includes(on)) location.hash = 'settings/' + bad[0];
    out.append(el('div', 'bad', 'Nothing was saved. Fix the fields marked above.'));
    return;
  }
  const f = { ...storedForm(S.VALUES), ...T };
  const password = passwordTyped();
  if (!steps().length && !password) {
    out.append(el('div', 'hint', 'Nothing to save: this is what the stick holds.'));
    return;
  }
  /* First: refused, and nothing else is written. */
  if (password) {
    if (!(await ACCOUNT.changePassword({ user: f.user, pass: f.pass, again: f.pass2, current: f.cur }, UI.pwOut))) return;
    delete T.user;
    delete T.pass;
    delete T.pass2;
    delete T.cur;
    await ACCOUNT.afterPassword();
  }
  const [step] = steps();
  if (!step) return;
  const edits = new Map(step.pairs);
  let turned = false;
  await saveValues(out, edits, {
    confirmed: identityWrite(step.pairs),
    before: async (o) => {
      if (!(writesModel(step.pairs) && switchOff())) return true;
      turned = await setIdentitySwitch(true, o);
      return turned;
    },
    applyNow: true,
    terse: true,
  });
  SAVED = true;
  /* No detail of the old router was written: sending them goes back off. */
  if (turned && !MODEL.some(({ key }) => step.pairs.some(([k]) => k === key) && !edits.has(key))) {
    if (await setIdentitySwitch(false, out)) {
      out.append(el('div', 'warn', 'No detail of the old router was saved, so sending them is off again.'));
    }
  }
  /* What was written is no longer typed, also where the stick stores a login
     only after trying it. */
  const done = step.pairs.filter(([k]) => !edits.has(k));
  for (const [k] of done) delete T[k.startsWith('VLAN_') ? 'vlan' : idOf(k)];
  if (done.some(([k]) => k.startsWith('VLAN_'))) delete T.vid;
  for (const id of Object.keys(T)) {
    /* A VLAN ID means nothing without the choice it was typed under. */
    if (id === 'vid' && T.vlan !== undefined) continue;
    const left = plan({ [id]: T[id] });
    if (!left.pairs.length && !left.net.length) delete T[id];
  }
  /* The next step is offered only after one that was made. */
  const [next] = steps();
  NEXT = !edits.size && next && next.name !== 'rest' ? next.name : null;
}

/* Values read again after this page was drawn (a trial that ended, another
   save) are shown, unless a field here has the focus. */
document.addEventListener('values-read', () => {
  const at = document.activeElement || {};
  if (!BUSY && !/^simple-/.test(at.id || '') && at.name !== 'simple-vlan') render();
});
document.addEventListener('edits-changed', paintPending);

export { wireSettings, resetSettings, render as renderSettings, settingsPending };
