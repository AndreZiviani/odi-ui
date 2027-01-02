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
import { $, el, reconcile } from './dom.js';
import { S, identityReported } from './state.js';
import { valueProblem, passwordProblem, snFromHex } from './validate.js';
import { saveValues, setIdentitySwitch, applyOmci, omciCost } from './save.js';
import {
  FIELDS, VLAN_CHOICES, initForm, planChanges, identityWrite, ploamParse, vidProblem, field, makeInput, showTick, secretHint,
} from './wizard.js';

const MODEL = FIELDS.filter((x) => x.model);
const ADDRESS = [
  { id: 'ip', key: 'LAN_IP_ADDR', label: 'Management address', hint: 'Where this page answers.' },
  { id: 'mask', key: 'LAN_SUBNET', label: 'Management netmask' },
];
const NOT_SENT = 'These are stored but are NOT being sent to your provider: the stick reports the image defaults.';

/* The credential write of System, Access, handed in by app.js. */
let ACCOUNT = null;
function wireSettings(account) { ACCOUNT = account; }

/* What was typed and is not stored yet, by field id. */
let T = {};
/* Why the last Save was refused, by field id. */
let WHY = {};
let BUSY = false;
let SAVED = false;
/* The parts of the page a keystroke repaints. */
let UI = null;

function resetSettings() { T = {}; WHY = {}; BUSY = false; SAVED = false; UI = null; }

/* The form as the stick holds it. */
function storedForm(V) {
  const f = initForm(V);
  for (const { id, key } of [...FIELDS, ...ADDRESS]) if (!(id in f)) f[id] = V[key] || '';
  return { ...f, user: 'admin', pass: '', pass2: '', cur: '' };
}

/* What a save of `typed` would write: the line settings, and the address. The
   VLAN is left out unless the answer on this page changed. */
function plan(typed, V = S.VALUES) {
  const held = storedForm(V);
  const f = { ...held, ...typed };
  if (held.vlan === 'keep' || (f.vlan === held.vlan && (f.vlan !== 'stick' || f.vid === held.vid))) f.vlan = undefined;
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
  if (f.pass || f.pass2) {
    const why = passwordProblem(f.user, f.pass, f.pass2);
    if (why) out.pass2 = why;
  }
  return out;
}

const switchOff = () => identityReported() === false;
const modelStored = () => MODEL.some(({ key }) => S.VALUES[key]);
const writesModel = (pairs) => pairs.some(([k]) => MODEL.some((x) => x.key === k));

/* What a Save does to the line, said before it is pressed. */
function effects() {
  const { pairs, net } = plan(T);
  const turnsOn = writesModel(pairs) && switchOff();
  const said = [];
  if (turnsOn) said.push('Saving turns on sending the old router details to your provider.');
  if (turnsOn || omciCost(pairs.map(([k]) => k), S.VALUES, Object.fromEntries(pairs)) === 'internet') {
    said.push('Saving drops the internet for a moment.');
  }
  if (pairs.some(([k]) => k === 'ELAN_MAC_ADDR')) said.push('The new MAC address takes effect after a restart.');
  if (net.length) said.push('A new address is tried on its own, after anything else.');
  return said.join(' ');
}

function paint() {
  if (!UI) return;
  UI.effects.textContent = effects();
  UI.effects.hidden = !UI.effects.textContent;
}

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

function row(x, f, opts, label) {
  const r = field('simple-' + x.id, label || x.label, input(x, f, opts), x.hint);
  UI.msg[x.id] = r.msg;
  r.msg.textContent = WHY[x.id] || '';
  return r.wrap;
}

function secret(x, f, key) {
  const wrap = row(x, f, { secret: true, placeholder: secretHint(key) });
  wrap.append(showTick(wrap.children[1]));
  return wrap;
}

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

function loginSection(f) {
  const of = (id) => FIELDS.find((x) => x.id === id);
  return section('From your provider or old router',
    el('p', 'help', 'Change only what your provider or your old router gave you. An empty field keeps what is stored.'),
    row(of('sn'), f), secret(of('ploam'), f, 'GPON_PLOAM_PASSWD'), row(of('loid'), f), secret(of('loidpw'), f, 'LOID_PASSWD'), row(of('mac'), f));
}

function modelSection(f) {
  const det = el('details', 'more block');
  det.id = 'simple-model-block';
  det.open = modelStored() || MODEL.some(({ id }) => id in T);
  det.append(el('summary', null, 'Model of the old router'),
    el('p', 'help', 'Only if your provider accepts the old router and no other. Saving any of these also turns on sending them.'));
  if (modelStored() && switchOff()) {
    const warn = el('div', 'callout warn', NOT_SENT + ' ');
    const b = el('button', null, 'Send them (the internet drops for a moment)');
    b.type = 'button';
    b.onclick = () => busy(async () => {
      UI.out.textContent = '';
      if (await setIdentitySwitch(true, UI.out)) await applyOmci(UI.out, true, false, { raw: false });
      SAVED = true;
      render();
    });
    warn.append(b);
    det.append(warn);
  }
  det.append(...MODEL.map((x) => row(x, f)));
  return det;
}

function vlanSection(f) {
  if (storedForm(S.VALUES).vlan === 'keep') {
    const p = el('p', null, 'Set in Advanced. ');
    p.append(link('#config/vlan', 'See the VLAN setting'));
    return section('Internet VLAN', p);
  }
  const s = section('Internet VLAN');
  const vid = row({ id: 'vid', label: 'VLAN ID', hint: 'The number your provider gave you, 1 to 4094.' }, f);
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
  const pw = (id, label, opts) => row({ id, label }, f, opts);
  UI.pwOut = UI.pwOut || el('div');
  const pass = pw('pass', 'New password', { secret: true, placeholder: '4 to 128 characters' });
  const again = pw('pass2', 'Again', { secret: true });
  return section('This stick',
    ...ADDRESS.map((x) => row(x, f)),
    el('h3', 'sec', 'Password of this page'),
    el('p', 'help', 'Leave the new password empty to keep the one you have.'),
    pw('user', 'Username'), pw('cur', 'Current password', { secret: true }), pass, again, UI.pwOut);
}

function render() {
  const host = $('#simple-settings');
  const line = $('#simple-line');
  line.hidden = !SAVED;
  if (S.FW.defaultauth) {
    const p = el('p', 'callout warn', 'The settings are kept back until this stick has a password of its own. ');
    p.append(link('#system/access', 'Set a password'));
    UI = null;
    reconcile(host, p);
    return;
  }
  if (!Object.keys(S.VALUES).length) { UI = null; reconcile(host, el('p', 'lede', 'Reading the settings.')); return; }
  const f = { ...storedForm(S.VALUES), ...T };
  UI = { msg: {}, out: (UI && UI.out) || el('div'), pwOut: UI && UI.pwOut, effects: el('p', 'callout warn') };
  UI.out.id = 'simple-out';
  const b = el('button', 'primary', 'Save');
  b.type = 'button';
  b.id = 'simple-save';
  b.onclick = () => busy(save);
  b.disabled = BUSY;
  host.textContent = '';
  host.append(loginSection(f), modelSection(f), vlanSection(f), stickSection(f), UI.effects, b, UI.out);
  paint();
}

async function busy(run) {
  if (BUSY) return;
  BUSY = true;
  try { await run(); } finally { BUSY = false; render(); }
}

async function save() {
  const out = UI.out;
  out.textContent = '';
  if (UI.pwOut) UI.pwOut.textContent = '';
  WHY = problems();
  if (Object.keys(WHY).length) {
    out.append(el('div', 'bad', 'Nothing was saved. Fix the fields marked above.'));
    return;
  }
  const f = { ...storedForm(S.VALUES), ...T };
  const { pairs, net } = plan(T);
  const password = Boolean(f.pass || f.pass2);
  if (!pairs.length && !net.length && !password) {
    out.append(el('div', 'hint', 'Nothing to save: this is what the stick holds.'));
    return;
  }
  /* First: refused, and nothing else is written. */
  if (password) {
    if (!(await ACCOUNT.changePassword({ user: f.user, pass: f.pass, again: f.pass2, current: f.cur }, UI.pwOut))) return;
    delete T.pass;
    delete T.pass2;
    delete T.cur;
    await ACCOUNT.afterPassword();
  }
  const edits = new Map(pairs.length ? pairs : net);
  if (edits.size) {
    await saveValues(out, edits, {
      confirmed: identityWrite(pairs),
      before: async (o) => !(writesModel(pairs) && switchOff()) || setIdentitySwitch(true, o),
      applyNow: true,
      terse: true,
    });
    SAVED = true;
  }
  if (pairs.length && net.length) {
    out.append(el('div', 'warn', 'The new address is not changed yet: it is tried on its own. Press Save again.'));
  }
  /* What is stored now is no longer typed. */
  for (const id of Object.keys(T)) {
    const left = plan({ [id]: T[id] });
    if (!['user', 'pass', 'pass2', 'cur'].includes(id) && !left.pairs.length && !left.net.length) delete T[id];
  }
}

export { wireSettings, resetSettings, render as renderSettings };
