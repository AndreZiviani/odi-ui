/*
 * The setup wizard: the few settings a new stick needs, asked in order, on top
 * of the page. A few settings only; the rest is on the Settings page and in
 * Advanced, and "Skip, I'll do it later" is on every step. Its fields (FIELDS,
 * VLAN_CHOICES) and what they write (planChanges) are shared with Settings.
 *
 * It writes through the same code as the Config save bar: withPairs (the LOID
 * pairs), POST /api/config with the identity confirmation, then the omci apply
 * (applyOmci) the keys call for, and vlanRisk for the warning. What it adds is
 * the questions, a validation that mirrors docs/SETTINGS.md of odi-oss (the
 * PLOAM password forms in particular) and the live view of the registration.
 *
 * The marker. /etc/config/confd.setup, a switch file owned by confd (POST
 * /api/switch), says the wizard was completed or skipped, so every browser
 * agrees. No key of the image is involved, and a factory reset removes it. It
 * is written by every way out of the wizard (finish, "Skip", the close button,
 * Escape) and silently by the first status that shows O5. It is left alone
 * while the fibre is down. Only a page unload mid-wizard leaves it unset.
 *
 * Auto-open, exactly: no marker, light on the fibre, and the ONU not in O5.
 * "Light" is what the page already reads: no LOS or LOF asserted and a receive
 * power at or above the bottom of the Status scale (OPTICS.rx.lo). A stick
 * configured before the wizard existed is in O5 (marker written, wizard never
 * shown) or has light and is not (wizard pre-filled with what it holds, and any
 * way out sets the marker).
 *
 * ssh logs in as root with keys only, so the first step can also add one public
 * key through /api/sshkeys, checked by the same sshKeyProblem as System, Access
 * against the keys already installed. The admin password is not asked here:
 * while the built-in one is in force the page is the password form of System,
 * Access and nothing else (pwGate), so the wizard opens only after a save.
 *
 * Secrets (the PLOAM password, the LOID password) are typed
 * into password fields and shown as dots in the review; a field left empty
 * keeps what the stick holds, so an untouched secret is never rewritten.
 */

import { $, el, send } from './dom.js';
import { S, imageAware, settingOf, vlanRisk, leavesOltRules, costBadge, pwGate, identityReported, vlanChoice, twoTags } from './state.js';
import { valueProblem, sshKeyProblem, snFromHex } from './validate.js';
import { withPairs, encode, applyOmci, offerLater, readBack, omciCost, ALL_WAITING } from './save.js';
import { OPTICS, STATES, drawLadder, lineFacts } from './status.js';
import { parseOmci } from './omci.js';
import { identityTrialActive } from './identitytrial.js';
import { installedRules, parseServices } from './services.js';
import { routerSay } from './lanes.js';
import { waitingRisk, drawing } from './delivery.js';
import { linkCheck, onuIdOf, pwOf, omciState, LOOP_RESETS } from './linkcheck.js';

const MARKER = 'confd.setup';
const SECRETS = ['GPON_PLOAM_PASSWD', 'LOID_PASSWD', 'LOID_PASSWD_OLD'];
const POLL_MS = 3000;
/* About 36 s without O5: long enough for a normal registration, after which
   the hint says what usually holds it back. */
const STALL_POLLS = 12;
const MAX_POLLS = 100;
/* Polls in a row with the same MIB before the line for the router is read:
   the OLT can still be writing the rules when the first GEM port shows. */
const SETTLE_POLLS = 3;

const W = {
  open: false, auto: false, steps: [], step: '', phase: 'edit', f: {},
  key: '', keys: [],   /* the public key to add, and the lines already installed */
  keysErr: '',         /* why the installed keys could not be listed, when they could not */
  timer: 0, polls: 0, autoTried: false, marking: false,
  live: null, out: null, msgs: {}, keysEl: null, held: [], rereg: false,
  asking: null,        /* the review that still asks the stick what its warning has to say; Apply waits for it */
  waits: '',           /* the apply that what it stored still needs: 'full', 'live' or none */
  busy: 0,             /* writes and applies of the setup still running; both outlive the dialog */
};

/* ------------------------------------------------------------ validation */

/*
 * The fields of the login, asked here and on the Settings page of simple mode:
 * one name, label and hint each. `model` is what the old router reported, which
 * the stick sends only while the identity switch is on.
 */
const FIELDS = [
  { id: 'sn', key: 'GPON_SN', label: 'Serial number', hint: 'Four letters and eight hex digits, such as ABCD0123ABCD. The same '
    + 'number as 16 hex digits, the modem ID on the label of an ISP modem, is converted. A wrong serial keeps the stick off the line.' },
  { id: 'ploam', key: 'GPON_PLOAM_PASSWD', label: 'PLOAM password (optional)', secret: true, hint: 'Many ISPs do not use one. '
    + '1 to 10 characters, or 20 hex digits, or 0x and up to 20 hex digits. Leave it empty to keep what is stored.' },
  { id: 'loid', key: 'LOID', label: 'LOID', hint: 'Only some ISPs use a LOID and its password. Leave both empty if yours did not.' },
  { id: 'loidpw', key: 'LOID_PASSWD', label: 'LOID password', secret: true, hint: 'Leave it empty to keep what is stored.' },
  { id: 'mac', key: 'ELAN_MAC_ADDR', label: 'MAC address', hint: 'The MAC address of the stick, 12 hex digits. Most people leave it. '
    + 'A new one takes effect after a restart.' },
  { id: 'vendor', key: 'ONU_VENDOR_ID', model: true, label: 'Vendor id', hint: 'Four characters.' },
  { id: 'model', key: 'GPON_ONU_MODEL', model: true, label: 'Model' },
  { id: 'hwver', key: 'ONU_HW_VERSION', model: true, label: 'Hardware version' },
  { id: 'sw1', key: 'OMCI_SW_VER1', model: true, label: 'Software version, first image' },
  { id: 'sw2', key: 'OMCI_SW_VER2', model: true, label: 'Software version, second image' },
  { id: 'product', key: 'OMCI_VENDOR_PRODUCT_CODE', model: true, label: 'Product code', hint: 'A number.' },
];
const fieldOf = (id) => FIELDS.find((x) => x.id === id);

const rowOf = (name) => S.SCHEMA.find((r) => r.name === name);
const check = (name, v) => { const r = rowOf(name); return r ? valueProblem(r, v) : null; };

/*
 * The PLOAM password, in the forms the image accepts (odi_gpon_parse_pw, and
 * docs/SETTINGS.md): exactly 20 hex digits are 10 bytes; 0x and 2 to 20 hex
 * digits (whole bytes) are those bytes, zero-padded; 1 to 10 other characters
 * are the text itself, even when each is a hex digit. The store takes only the
 * 20 digits (hex20), so every form is turned into them here, the text and the
 * short hex zero-padded the way the image pads them. Empty means unchanged.
 * Never echoes the input.
 */
const PLOAM_FORMS = 'Use 1 to 10 characters, or 20 hex digits, or 0x and 2 to 20 hex digits.';
function ploamParse(raw) {
  if (raw === '') return { empty: true };
  if (/[^\x20-\x7e]/.test(raw)) return { error: 'Printable ASCII only. ' + PLOAM_FORMS };
  const hex = (h) => ({ hex: (h + '0'.repeat(20)).slice(0, 20).toLowerCase() });
  const isHex = (h) => /^[0-9a-fA-F]*$/.test(h);
  if (raw.length > 2 && /^0[xX]/.test(raw)) {
    const h = raw.slice(2);
    if (isHex(h) && h.length % 2 === 0 && h.length <= 20) return hex(h);
  }
  if (raw.length === 20) {
    return isHex(raw) ? hex(raw)
      : { error: '20 characters are read as hex digits (0-9, a-f), and these are not. ' + PLOAM_FORMS };
  }
  if (raw.length <= 10) {
    return hex([...raw].map((c) => c.charCodeAt(0).toString(16).padStart(2, '0')).join(''));
  }
  return { error: PLOAM_FORMS };
}

const vidProblem = (v) => (!/^[1-9]\d{0,3}$/.test(v) || Number(v) > 4094 ? 'A VLAN ID is a whole number from 1 to 4094.' : null);
const priProblem = (v) => (!/^[0-7]$/.test(v) ? 'The priority is a whole number from 0 to 7.' : null);

/* What is wrong with each field of the ISP step and the VLAN step, null when fine. */
function problems(f) {
  const p = {};
  p.sn = f.sn === '' ? 'Enter the serial number your ISP gave you.' : check('GPON_SN', f.sn);
  p.ploam = ploamParse(f.ploam).error || null;
  p.loid = f.loid === '' ? null : check('LOID', f.loid);
  p.loidpw = f.loidpw === '' ? null : check('LOID_PASSWD', f.loidpw);
  if (f.vlan === 'stick') {
    p.vid = vidProblem(f.vid);
    p.pri = priProblem(f.pri);
  }
  return p;
}
const firstProblem = (p) => Object.values(p).find((x) => x) || null;

/* ------------------------------------------------------ choices and keys */

/* The VLAN question as the stored keys answer it, see vlanChoice(). A line with
   two tags is set on Config > VLAN, which also knows the restart it takes: the
   wizard only keeps it. */
function choiceOf(V) {
  const id = vlanChoice(V);
  return twoTags(id) ? 'keep' : id;
}

/* The keys a choice sets, only those that differ from what the stick holds.
   A stored priority above 7 (255 is the factory one) is read as 0 by the
   image, so it counts as 0 here. An outer VLAN left stored under the rules of
   the OLT would be read again with type 1, so it goes, and so does the TPID
   for two tags, with which nothing comes down on a line with one. */
function vlanKeys(f, V) {
  if (f.vlan === 'keep') return [];
  const effPri = V.VLAN_MANU_TAG_PRI !== undefined && Number(V.VLAN_MANU_TAG_PRI) > 7 ? '0' : V.VLAN_MANU_TAG_PRI;
  const want = f.vlan === 'olt' ? (vlanChoice(V) !== 'olt' ? [['VLAN_CFG_TYPE', '0']] : [])
    : f.vlan === 'router' ? [['VLAN_CFG_TYPE', '1'], ['VLAN_MANU_MODE', '0']]
    : [['VLAN_CFG_TYPE', '1'], ['VLAN_MANU_MODE', '1'], ['VLAN_MANU_TAG_VID', f.vid], ['VLAN_MANU_TAG_PRI', f.pri]];
  if (f.vlan !== 'olt' && V.VLAN_MANU_OUTER_VID) want.push(['VLAN_MANU_OUTER_VID', '']);
  if (f.vlan !== 'olt' && V.SVLAN_TPID_8100 === '1') want.push(['SVLAN_TPID_8100', '0']);
  return want.filter(([k, v]) => (k === 'VLAN_MANU_TAG_PRI' ? effPri : V[k]) !== v);
}

/* The wizard's own form, pre-filled from what the stick holds. */
function initForm(V = S.VALUES) {
  const pri = V.VLAN_MANU_TAG_PRI;
  return {
    sn: V.GPON_SN || '', ploam: '', loid: V.LOID || '', loidpw: '',
    vlan: choiceOf(V), vid: V.VLAN_MANU_TAG_VID || '',
    pri: pri === undefined || pri === '' || Number(pri) > 7 ? '0' : pri,
  };
}

/*
 * What applying would write, and how to show it: { pairs, rows }. pairs are the
 * changed keys (the LOID pairs included, as Config writes them); rows say
 * old -> new per key, the secrets as dots. Empty when nothing the form holds
 * differs from the stick.
 */
function planChanges(f, V = S.VALUES) {
  const own = [];
  /* A field left empty, or not asked for, is not written. */
  for (const { id, key } of FIELDS) {
    const typed = f[id] || '';
    if (typed === '') continue;
    const now = String(V[key] || '');
    if (id === 'ploam') {
      const pl = ploamParse(typed);
      if (pl.hex && pl.hex !== now.toLowerCase()) own.push([key, pl.hex]);
    } else if (typed !== now && !(id === 'mac' && typed.toLowerCase() === now.toLowerCase())) own.push([key, typed]);
  }
  if (f.vlan !== undefined) own.push(...vlanKeys(f, V));
  const pairs = withPairs(own);
  const rows = pairs.map(([key, neu]) => {
    const secret = SECRETS.includes(key);
    const old = V[key];
    return {
      key, secret, label: (S.META[key] || {}).label || key,
      old: secret ? (old ? 'set' : 'not set') : (old === undefined || old === '' ? 'not set' : old),
      neu: secret ? '•••••• (hidden)' : neu,
      cls: (settingOf(key) || {}).apply || null,
      /* Why a priority nobody typed is among the changes. */
      note: key === 'VLAN_MANU_TAG_PRI' && !old ? 'The stick tags only with a priority set. 0 is the ordinary one.' : '',
    };
  });
  return { pairs, rows };
}

/* The body of the write: the pairs and, for an identity key, its confirmation. */
const identityWrite = (pairs) => pairs.some(([k]) => (rowOf(k) || {}).writable === 'identity');

function writeBody(pairs) {
  const body = [...pairs];
  if (identityWrite(pairs)) body.push(['_confirm', 'identity']);
  return encode(body);
}

/* ------------------------------------------------------------- the rule */

const markerOn = () => Boolean((S.FW.switches || {})[MARKER]);

/*
 * What a status read means for the wizard: 'mark' (O5: write the marker, show
 * nothing), 'open' (no marker, light, not O5) or 'none'. `facts` is lineFacts of
 * the answer, null when the read failed. No marker support or no firmware read
 * is 'none', so a stick that cannot keep the marker is never nagged, and a
 * fibre with no light writes and shows nothing.
 */
function decide(facts, state = S) {
  const sw = (state.FW || {}).switches;
  if (!facts || !sw || typeof sw[MARKER] !== 'boolean' || sw[MARKER]) return 'none';
  if (!facts.state) return 'none';
  if (facts.state === 'O5') return 'mark';
  const light = !facts.los && facts.rx !== null && facts.rx >= OPTICS.rx.lo;
  return light ? 'open' : 'none';
}

async function wfetch(path, init = {}) {
  return send(path, { cache: 'no-store', ...init });
}
const post = (path, body) => wfetch(path, {
  method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body,
});

async function setMarker() {
  if (markerOn()) return true;
  try {
    const j = await (await post('/api/switch', new URLSearchParams({ name: MARKER, on: '1' }).toString())).json();
    if (j.ok && j.on) {
      S.FW.switches = { ...(S.FW.switches || {}), [MARKER]: true };
      return true;
    }
  } catch (e) { /* the marker is advisory: the wizard just shows again next time */ }
  return false;
}

/* Called with every status read by app.js. */
async function wizardSeen(facts) {
  /* Not while the page is only the password form. */
  if (!imageAware() || pwGate()) return;
  const d = decide(facts);
  if (d === 'mark' && !W.marking) {
    W.marking = true;
    try { await setMarker(); } finally { W.marking = false; }
  } else if (d === 'open' && !W.open && !W.autoTried) {
    W.autoTried = true;
    openWizard(true);
  }
}

/* ------------------------------------------------------------ the dialog */

const isOpen = () => W.open;

function showDialog(on) {
  const d = $('#wizard');
  if (on) {
    if (typeof d.showModal === 'function') { if (!d.open) d.showModal(); } else d.setAttribute('open', '');
  } else if (typeof d.close === 'function') { if (d.open) d.close(); } else d.removeAttribute('open');
}

function openWizard(auto) {
  if (W.open || pwGate()) return;
  clearInterval(W.timer);
  Object.assign(W, {
    open: true, auto: !!auto, phase: 'edit', f: initForm(),
    polls: 0, live: null, out: null, key: '', keys: [], keysErr: '', keysEl: null,
    steps: ['access', 'isp', 'vlan', 'review'],
  });
  showDialog(true);
  loadKeys();
  go(W.steps[0]);
}

/* Every way out: the marker first. */
async function exitWizard() {
  if (!W.open) return;
  clearInterval(W.timer);
  W.timer = 0;
  await setMarker();
  W.open = false;
  W.live = null;
  showDialog(false);
  handOver();
}

/* What was stored and not applied goes to the save bar with its Apply now:
   nothing else on the page would offer it again. While something still runs,
   its answer decides (running). */
function handOver() {
  if (W.busy) return;
  if (W.waits) offerLater(W.waits === 'full');
  W.waits = '';
}

/* A write or an apply of the setup, which may be closed before the answer. */
async function running(run) {
  W.busy++;
  try { await run(); } finally {
    W.busy--;
    if (!W.open) handOver();
  }
}

/* Escape: the browser would close the dialog by itself and skip the marker. */
function onCancel(ev) {
  if (ev && ev.preventDefault) ev.preventDefault();
  exitWizard();
}

/* ---------------------------------------------------------------- steps */

const TITLES = {
  access: 'Admin access', isp: 'Your ISP login', vlan: 'VLAN', review: 'Review and apply',
};

function go(id) {
  W.step = id;
  render();
}

function render() {
  const body = $('#wizard-body');
  body.textContent = '';
  const live = W.phase === 'live';
  const i = W.steps.indexOf(W.step);
  /* After an apply that rebuilt the connections in place nothing registers:
     the ladder then only shows where the line is. */
  $('#wizard-title').textContent = live ? (W.rereg ? 'Registering with the OLT' : 'Line status') : TITLES[W.step];
  $('#wizard-count').textContent = live ? 'Applied' : `Step ${i + 1} of ${W.steps.length}`;
  const list = $('#wizard-steps');
  list.textContent = '';
  W.steps.forEach((s, n) => {
    const li = el('li', n < i || live ? 'done' : null, TITLES[s]);
    if (n === i && !live) li.setAttribute('aria-current', 'step');
    list.append(li);
  });
  W.msgs = {};
  if (live) stepLive(body);
  else ({ access: stepAccess, isp: stepIsp, vlan: stepVlan, review: stepReview }[W.step])(body);
  paint();
  $('#wizard-title').focus();
}

/* A labelled input with its message line. */
function field(id, label, input, hint) {
  const wrap = el('div', 'wiz-field');
  const l = el('label', null, label);
  l.htmlFor = id;
  input.id = id;
  const msg = el('p', 'wiz-msg bad');
  msg.id = id + '-msg';
  msg.setAttribute('role', 'alert');
  input.setAttribute('aria-describedby', id + '-msg' + (hint ? ' ' + id + '-hint' : ''));
  wrap.append(l, input);
  if (hint) { const h = el('p', 'help', hint); h.id = id + '-hint'; wrap.append(h); }
  wrap.append(msg);
  return { wrap, input, msg };
}

const secretHint = (key) => (S.VALUES[key] ? 'Unchanged: a password is set' : 'None set');

function makeInput(value, onInput, opts = {}) {
  const i = el('input');
  i.type = opts.secret ? 'password' : 'text';
  i.value = value;
  i.autocomplete = 'off';
  i.spellcheck = false;
  if (opts.placeholder) i.placeholder = opts.placeholder;
  i.oninput = () => onInput(i.value);
  return i;
}

const textInput = (value, onInput, opts) => makeInput(value, (v) => { onInput(v); paint(); }, opts);

/* A "show what I type" tick for a password field. */
function showTick(input) {
  const l = el('label', 'wiz-show');
  const c = el('input');
  c.type = 'checkbox';
  c.onchange = () => { input.type = c.checked ? 'text' : 'password'; };
  l.append(c, document.createTextNode(' Show what I type'));
  return l;
}

function stepAccess(body) {
  /* Past the gate with the default still in force: a safe-mode boot after a
     save. confd adds no key for the rest of that boot. */
  if (S.FW.defaultauth) {
    body.append(el('p', 'lede', 'This is a safe-mode boot: it runs on the built-in admin / admin until the '
      + 'reboot, so it adds no SSH key. Add one after the reboot under System, Access, or go on.'));
    return;
  }
  body.append(el('p', 'lede', 'This page has its own password. You can add an SSH key below, or go on.'));
  body.append(el('h3', 'sec', 'SSH key'));
  body.append(el('p', 'help', 'ssh logs in as root with keys only; there is no ssh password. Paste a public key '
    + '(the contents of a .pub file) to add it, or leave this empty.'));
  W.keysEl = el('p', 'hint');
  body.append(W.keysEl);
  paintKeys();
  const k = field('wiz-sshkey', 'Add an SSH key (optional)', textInput(W.key, (v) => { W.key = v.trim(); }));
  k.input.placeholder = 'ssh-ed25519 AAAA\u2026 comment';
  W.msgs.key = k.msg;
  body.append(k.wrap);
}

/* The keys already on the stick, so a legacy stick is not given a duplicate:
   a count and the comments, never a key. */
const keyLabel = (line) => {
  const [type, blob = '', ...c] = String(line).split(/\s+/);
  return type + ' ' + (c.join(' ') || '\u2026' + blob.slice(-8));
};
function paintKeys() {
  if (!W.keysEl) return;
  W.keysEl.textContent = W.keysErr ? `The installed keys could not be listed: ${W.keysErr}.`
    : W.keys.length
      ? `${W.keys.length} key${W.keys.length === 1 ? '' : 's'} installed: ${W.keys.map(keyLabel).join(', ')}.`
      : 'No keys installed yet.';
}
async function loadKeys() {
  W.keysErr = '';
  try {
    const j = await (await wfetch('/api/sshkeys')).json();
    W.keys = (j.keys || []).map((x) => x.line);
    /* A file the daemon will not list, too large or unreadable, is not "no keys". */
    if (!j.keys) W.keysErr = j.error || 'no list came back';
  } catch (e) { W.keys = []; }
  paintKeys();
  if (W.step === 'access') paint();
}

function stepIsp(body) {
  const f = W.f;
  body.append(el('p', 'lede', 'What your ISP gave you for this connection. A field already filled in is what '
    + 'the stick holds now: leave it as it is unless your ISP says otherwise.'));
  /* 16 hex digits, the way a modem label gives the serial, become the stored form in the field. */
  const snIn = textInput(f.sn, (v) => {
    const conv = snFromHex(v);
    f.sn = conv || v.trim();
    if (conv) snIn.value = conv;
  });
  const sn = field('wiz-sn', fieldOf('sn').label, snIn, fieldOf('sn').hint);
  const pl = field('wiz-ploam', fieldOf('ploam').label,
    textInput(f.ploam, (v) => { f.ploam = v; }, { secret: true, placeholder: secretHint('GPON_PLOAM_PASSWD') }),
    fieldOf('ploam').hint);
  const det = el('details', 'wiz-loid');
  det.open = Boolean(f.loid) || Boolean(f.loidpw);
  det.append(el('summary', null, 'My ISP gave me a LOID'));
  det.append(el('p', 'help', fieldOf('loid').hint));
  const li = field('wiz-loid', fieldOf('loid').label, textInput(f.loid, (v) => { f.loid = v.trim(); }));
  const lp = field('wiz-loidpw', fieldOf('loidpw').label,
    textInput(f.loidpw, (v) => { f.loidpw = v; }, { secret: true, placeholder: secretHint('LOID_PASSWD') }));
  det.append(li.wrap, lp.wrap, showTick(lp.input));
  W.msgs = { sn: sn.msg, ploam: pl.msg, loid: li.msg, loidpw: lp.msg };
  body.append(sn.wrap, pl.wrap, showTick(pl.input), det);
}

const KEEP_TWO = ['keep', 'Keep the two VLANs',
  'The stick adds an outer VLAN. That is set in Advanced, and it takes a restart of the stick.'];
const VLAN_CHOICES = [
  ['olt', 'Automatic', 'The stick follows the rules your provider sends. With no rules, it changes no tag.'],
  ['router', 'My router adds the VLAN',
    'The stick adds and removes no tag: the router sends its frames already tagged with the VLAN your ISP uses.'],
  ['stick', 'The stick adds the VLAN', 'The stick tags untagged frames, and your router sends them untagged.'],
];

function stepVlan(body) {
  const f = W.f;
  body.append(el('p', 'lede', 'Who puts the VLAN tag on your internet traffic? If you do not know, your '
    + 'router settings or your ISP say: a VLAN ID in the router WAN settings means the router tags it.'));
  const set = el('fieldset', 'wiz-choices');
  set.append(el('legend', null, 'Who tags the VLAN'));
  const sub = el('div', 'wiz-stick');
  const keep = f.vlan === 'keep';
  /* The drawing of Config for each answer, with the VLAN typed here. */
  const drawn = [];
  const draw = () => {
    for (const [id, box] of drawn) {
      box.textContent = '';
      box.append(drawing(id === 'keep' ? vlanChoice(S.VALUES) : id,
        (k) => (id === 'stick' && k === 'VLAN_MANU_TAG_VID' ? f.vid : S.VALUES[k]) || ''));
    }
  };
  for (const [id, label, help] of keep ? [KEEP_TWO, ...VLAN_CHOICES] : VLAN_CHOICES) {
    const row = el('label', 'wiz-choice');
    const r = el('input');
    r.type = 'radio';
    r.name = 'wiz-vlan';
    r.value = id;
    r.checked = f.vlan === id;
    r.disabled = keep && id !== 'keep';
    r.onchange = () => { f.vlan = id; sub.hidden = id !== 'stick'; paint(); };
    const picture = el('div', 'wiz-draw');
    drawn.push([id, picture]);
    row.append(r, el('strong', null, ' ' + label), el('span', 'help', help), picture);
    set.append(row);
    /* The fields of a choice sit under it, outside its label: on a phone its
       drawing stays in view while the number is typed. */
    if (id === 'stick') set.append(sub);
  }
  draw();
  const vid = field('wiz-vid', 'VLAN ID', textInput(f.vid, (v) => { f.vid = v.trim(); draw(); }), '1 to 4094.');
  const pri = field('wiz-pri', 'Priority', textInput(f.pri, (v) => { f.pri = v.trim(); }),
    '0 to 7; 0 unless your ISP says otherwise.');
  sub.hidden = f.vlan !== 'stick';
  sub.append(vid.wrap, pri.wrap);
  W.msgs = { vid: vid.msg, pri: pri.msg };
  body.append(set);
}

function stepReview(body) {
  const { pairs, rows } = planChanges(W.f);
  body.append(el('p', 'lede', rows.length || W.key
    ? 'These are the changes. Nothing is written until you apply.'
    : 'Nothing differs from what the stick holds, so there is nothing to write.'));
  const list = el('dl', 'wiz-review');
  if (W.key) list.append(el('dt', null, 'SSH key'), el('dd', null, 'add ' + keyLabel(W.key)));
  for (const r of rows) {
    const dt = el('dt', null, r.label + ' ');
    dt.append(el('span', 's-key mono', r.key));
    const dd = el('dd');
    dd.append(el('span', 'wiz-old', r.old), document.createTextNode(' → '), el('strong', null, r.neu));
    if (r.cls) dd.append(document.createTextNode(' '), costBadge(r.cls));
    if (r.note) dd.append(el('p', 'help', r.note));
    list.append(dt, dd);
  }
  body.append(list);
  if (pairs.some(([k]) => (settingOf(k) || {}).apply === 'internet')) {
    body.append(el('p', 'callout warn', 'The internet drops while the stick registers again with the OLT: '
      + 'about ten seconds, then however long the OLT takes (typically under a minute). With a wrong serial '
      + 'or PLOAM password it stays down until you correct it. '
      /* The wizard stores the login: a new stick has none to go back to. */
      + (identityTrialActive() ? 'On a line that works, change the login in Settings: there it goes back by itself. ' : '')
      + ALL_WAITING));
  }
  const after = { ...S.VALUES, ...Object.fromEntries(pairs) };
  const risk = vlanRisk(S.VALUES, after);
  const warn = el('p', 'callout warn', risk || '');
  warn.hidden = !risk;
  body.append(warn);
  /* The rules omcid has installed name the VLAN, or show that none is lost. A
     live apply also takes a VLAN change along that was saved earlier. */
  const leaves = leavesOltRules(S.VALUES, after);
  const live = omciCost(pairs.map(([k]) => k)) === 'live';
  W.asking = null;
  if (leaves || live) {
    const mine = W.asking = {};
    (async () => {
      const own = leaves ? vlanRisk(S.VALUES, after, await installedRules()) : risk;
      const text = [own, live ? await waitingRisk(pairs, own) : null].filter(Boolean).join(' ');
      warn.textContent = text;
      warn.hidden = !text;
      if (W.asking === mine) { W.asking = null; paint(); }
    })();
  }
  W.out = el('div', 'wiz-out');
  body.append(W.out);
}

/* The live view after the apply: the O1 to O5 ladder, the services and a hint. */
function stepLive(body) {
  const ol = el('ol', 'ladder');
  ol.setAttribute('aria-label', 'ONU state');
  const hint = el('p', 'state-note');
  hint.setAttribute('role', 'status');
  const svc = el('p', 'hint');
  const say = el('p', 'wiz-router');
  say.hidden = true;
  W.live = { ol, hint, svc, say, router: '', same: 0, mib: '', facts: null, gem: null };
  body.append(ol, hint, svc, say);
  const change = el('button', null, 'Change the login');
  change.type = 'button';
  change.onclick = () => {
    clearInterval(W.timer);
    W.phase = 'edit';
    W.live = null;
    go('isp');
  };
  body.append(change);
  if (W.out) body.append(W.out);
  paintLive();
}

/* ---------------------------------------------------- painting and nav */

function paint() {
  const next = $('#wizard-next');
  /* Pending: written, and the apply is waiting on its Apply now. */
  const done = W.phase === 'live' || W.phase === 'pending';
  const i = W.steps.indexOf(W.step);
  /* Not while it applies either: the answer, with its Try again, lands on this step. */
  $('#wizard-back').hidden = W.phase !== 'edit' || i <= 0;
  const set = (id, text) => { if (W.msgs[id]) W.msgs[id].textContent = text || ''; };
  let bad = null;
  if (W.step === 'access') {
    bad = W.key ? sshKeyProblem(W.key, W.keys) : null;
    set('key', bad);
  } else if (W.step === 'isp' || W.step === 'vlan') {
    const p = problems(W.f);
    for (const k of Object.keys(p)) set(k, p[k]);
    bad = W.step === 'isp' ? firstProblem({ sn: p.sn, ploam: p.ploam, loid: p.loid, loidpw: p.loidpw })
      : firstProblem({ vid: p.vid, pri: p.pri });
  }
  if (done) {
    next.textContent = 'Finish';
    next.disabled = false;
  } else if (W.step === 'review') {
    next.textContent = planChanges(W.f).pairs.length || W.key ? 'Apply' : 'Finish';
    next.disabled = W.phase === 'applying' || W.asking !== null;
  } else {
    next.textContent = 'Next';
    next.disabled = Boolean(bad);
  }
}

function back() {
  const i = W.steps.indexOf(W.step);
  if (i > 0) go(W.steps[i - 1]);
}

async function next() {
  if (W.phase === 'live' || W.phase === 'pending') { await exitWizard(); return; }
  if (W.step !== 'review') { go(W.steps[W.steps.indexOf(W.step) + 1]); return; }
  const { pairs } = planChanges(W.f);
  if (!pairs.length && !W.key) { await exitWizard(); return; }
  await running(() => apply(pairs));
}

/*
 * The key, the write, the apply, the marker, then the live view. Values
 * are never printed: a result line names the key and says saved or why not.
 */
async function apply(pairs) {
  const out = W.out;
  let pending = '';
  out.textContent = '';
  W.phase = 'applying';
  W.held = [];
  W.rereg = false;
  paint();
  try {
    /* The key first, before anything that changes the line: a refusal
       stops the setup with nothing applied, so Apply can simply be pressed
       again. */
    if (W.key && !(await addKey(out))) {
      W.phase = 'edit';
      paint();
      return;
    }
    if (pairs.length) {
      const r = await post('/api/config', writeBody(pairs));
      if (r.status === 401) {
        out.append(el('div', 'bad', 'The stick asked for a sign-in: reload this page.'));
        W.phase = 'edit';
        paint();
        return;
      }
      const res = await r.json();
      let failed = 0;
      for (const item of res.results || []) {
        if (!item.ok) failed++;
        out.append(el('div', item.ok ? 'good' : 'bad', item.ok ? `${item.name}: saved` : `${item.name}: ${item.error}`));
      }
      const omci = (res.needs || []).includes('omci');
      if (omci && W.waits !== 'full') W.waits = res.interrupts === false ? 'live' : 'full';
      await readBack(res, out);
      if (failed) {
        out.append(el('div', 'bad', 'Some keys were not saved, so nothing was applied. Fix them, or use Settings.'));
        W.phase = 'edit';
        paint();
        return;
      }
      if (omci) {
        /* The status lines only: the script output is for the Config page.
           VLAN keys alone go as live, as on the Config page. Anything but
           an apply that worked leaves the wizard saying so, with the Apply
           now that applyOmci offers; once that works, the live view. */
        /* Its Apply now (or Try again) waits until the marker is done: started before, its result would land
           while the wizard still says "Saved, not applied". A failed one
           offers itself again, so there is always a way on. */
        const done = await applyOmci(out, Boolean(res.interrupts), res.interrupts === false, {
          raw: false,
          hold: (b, full) => {
            const run = b.onclick;
            b.onclick = () => running(run);
            W.waits = full ? 'full' : 'live';
            if (W.phase !== 'pending') { b.disabled = true; W.held.push(b); }
          },
          then: (full) => { W.waits = ''; if (W.open && W.phase === 'pending') { W.rereg = full; startLive(); } },
        });
        if (done === 'ok' || done === 'reregistered') W.waits = '';
        pending = done === 'ok' || done === 'reregistered' ? '' : done === 'running' ? 'Not finished yet' : 'Saved, not applied';
        /* The live view's title: the ONU registers again after a full
           apply, and after a live one that re-registered all the same. */
        W.rereg = res.interrupts !== false || done === 'reregistered';
      }
    }
    await setMarker();
  } catch (e) {
    out.append(el('div', 'bad', String(e.message || e)));
    W.phase = 'edit';
    paint();
    return;
  }
  if (pending) {
    W.phase = 'pending';
    $('#wizard-count').textContent = pending;
    paint();
    for (const b of W.held.splice(0)) b.disabled = false;
    return;
  }
  startLive();
}

/* The live view, after an apply that worked. */
function startLive() {
  W.phase = 'live';
  W.polls = 0;
  render();
  clearInterval(W.timer);
  W.timer = setInterval(pollLive, POLL_MS);
  pollLive();
}

/* One public key, through the route System, Access uses (it refuses a
   duplicate). True once it is added; the key is then no longer pending. */
async function addKey(out) {
  const bad = sshKeyProblem(W.key, W.keys);
  if (bad) { out.append(el('div', 'bad', 'SSH key: ' + bad)); return false; }
  const j = await (await post('/api/sshkeys', new URLSearchParams({ key: W.key }).toString())).json();
  if (!j.ok) { out.append(el('div', 'bad', 'SSH key: ' + (j.error || 'refused'))); return false; }
  W.keys.push(W.key);
  W.key = '';
  out.append(el('div', 'good', 'SSH key: added. dropbear reads the file on every login.'));
  return true;
}

/* ------------------------------------------------------------ live view */

/* The line under the ladder for what the last reads said: the finding of the
   link check (linkcheck.js) for what the wizard reads. Pure. */
function liveHint(facts, polls, more) {
  if (!facts) return { cls: 'warn', text: 'No answer from the stick yet.' };
  const m = more || {};
  /* In O5 the stall counts from reaching it: the provisioning starts there. */
  const stall = facts.state === 'O5' && m.o5Polls !== undefined ? m.o5Polls : polls;
  const r = linkCheck({ ...facts, stalled: stall >= STALL_POLLS, onuId: m.onuId, pw: m.pw, gem: m.gem, identity: identityReported() });
  if (r.finding.stage === 'registered' && r.finding.cls === 'warn') {
    return { cls: 'warn', text: (facts.state ? (STATES[facts.state] || facts.state) + '. ' : '') + r.finding.text };
  }
  return { cls: r.finding.cls, text: r.finding.text };
}

function paintLive() {
  const L = W.live;
  if (!L) return;
  drawLadder(L.ol, L.facts && L.facts.state);
  const h = liveHint(L.facts, W.polls, { onuId: L.onuId, pw: L.pw, gem: L.gem === null ? undefined : L.gem, o5Polls: L.o5Polls || 0 });
  L.hint.className = 'state-note ' + h.cls;
  L.hint.textContent = h.text;
  L.svc.textContent = L.gem === null ? '' : L.gem
    ? `Services: the OLT provisioned ${L.gem} GEM port${L.gem === 1 ? '' : 's'}.`
    : 'Services: the OLT has not provisioned any yet.';
  const said = L.facts && L.facts.state === 'O5' && L.gem ? L.router : '';
  L.say.hidden = !said;
  L.say.textContent = '';
  if (said) L.say.append(el('b', null, 'On your router: '), document.createTextNode(said));
}

/*
 * What to set on the router, by the rule of the Status view (routerSay), once
 * the MIB has stayed the same for SETTLE_POLLS polls. True when nothing more is
 * to be read: the line is said, or this image cannot give one.
 */
async function readRouter(L) {
  const j = await (await wfetch('/api/omci?cmd=state')).json();
  /* A run that failed is asked again. An image without the verb answers with
     no ok at all. */
  if (j.ok === false) return false;
  const state = omciState(j.raw);
  if (!state) return true;
  const mib = JSON.stringify([state.mibSync, state.resets && [state.resets.olt, state.resets.local], L.gem]);
  L.same = mib === L.mib ? L.same + 1 : 1;
  L.mib = mib;
  if (L.same < SETTLE_POLLS) return false;
  /* Status says nothing in a MIB reset loop either: the rules are about to go. */
  const r = state.resets;
  if (r && r.loop && r.recent >= LOOP_RESETS) return false;
  const v = await (await wfetch('/api/omci?cmd=services')).json();
  if (v.ok === false) return false;
  const s = parseServices(v.raw);
  if (s && (s.summary.rebuild_pending !== '0' || s.summary.pending !== '0')) return false;
  L.router = s ? routerSay(s, S.VALUES) : '';
  return true;
}

async function pollLive() {
  const L = W.live;
  if (!L || !W.open) { clearInterval(W.timer); return; }
  W.polls++;
  let done = false;
  try {
    const j = await (await wfetch('/api/status')).json();
    L.facts = j.error ? null : lineFacts(j.raw);
    L.onuId = j.error ? undefined : onuIdOf(j.onu_id);
    L.pw = j.error ? null : pwOf(j.ploam_pw);
    L.o5Polls = L.facts && L.facts.state === 'O5' ? (L.o5Polls || 0) + 1 : 0;
    if (L.facts && L.facts.state === 'O5') {
      const m = await (await wfetch('/api/omci?cmd=me&me=268')).json();
      L.gem = m.ok === false ? null : parseOmci(m.raw || '').instances.length;
      /* A failed read here leaves the state and the ports read above. */
      if (L.gem) done = await readRouter(L).catch(() => false);
    } else { L.mib = ''; L.same = 0; }
  } catch (e) { L.facts = null; }
  if (W.live !== L) return;
  paintLive();
  if (done || W.polls >= MAX_POLLS) clearInterval(W.timer);
}

/* ---------------------------------------------------------------- wiring */

/* The Setup entry in the header: only on an image that says what its keys cost. */
function renderSetupEntry() {
  $('#setup-open').hidden = !imageAware();
}

function wireWizard() {
  $('#setup-open').onclick = () => openWizard(false);
  $('#wizard-next').onclick = next;
  $('#wizard-back').onclick = back;
  $('#wizard-skip').onclick = () => exitWizard();
  $('#wizard-x').onclick = () => exitWizard();
  $('#wizard').addEventListener('cancel', onCancel);
}

export {
  wireWizard, wizardSeen, renderSetupEntry, openWizard, exitWizard, onCancel, isOpen, decide, planChanges, writeBody,
  ploamParse, vidProblem, priProblem, problems, vlanKeys, choiceOf, initForm, liveHint, markerOn, back, next,
  MARKER, W, identityWrite, FIELDS, VLAN_CHOICES, field, makeInput, showTick, check, secretHint,
};
