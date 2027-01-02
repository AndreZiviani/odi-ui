/*
 * Load the whole module graph and drive it against fixture data.
 *
 * Splitting app.js into modules moved a class of mistake from "obvious" to
 * "silent": a missing export, an import that resolves to undefined, or an
 * import cycle that leaves a binding uninitialised produces a blank page and a
 * console error nobody sees, because the only way to run this page is to flash
 * a stick and open a browser.
 *
 * So: a DOM stub thin enough to be honest about what it is, the repo's own
 * schema files as fixtures, and an assertion that the page renders rows. It
 * does not check layout or CSS -- it checks that the pieces still fit.
 *
 *   node scripts/web-check.mjs        (via make check)
 */
import { existsSync, readFileSync, readdirSync } from 'fs';
import { fileURLToPath, URL as NodeURL } from 'url';
import { dirname, join } from 'path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

/* --- a DOM, to the depth this page actually uses ------------------------- */
/* Each node's parent, outside the node: tests stringify node trees. */
const PARENT = new WeakMap();
class El {
  constructor(tag) {
    this.tagName = tag; this.children = []; this.attrs = {};
    this.dataset = {}; this.options = [];
    this.style = { setProperty: (k, v) => { this.style[k] = v; } };
    this._text = ''; this.hidden = false; this.disabled = false;
    this.classList = {
      _s: new Set(),
      add: (c) => this.classList._s.add(c),
      remove: (c) => this.classList._s.delete(c),
      toggle: (c, on) => (on ? this.classList._s.add(c) : this.classList._s.delete(c)),
      contains: (c) => this.classList._s.has(c),
    };
  }
  /* className and classList are the same thing in a real DOM, and el() in
     dom.js sets className directly. Keeping them separate here meant
     classList.contains() answered false for every class the page assigns,
     which silently passed any test that only checked the happy path. */
  get className() { return [...this.classList._s].join(' '); }
  set className(v) {
    this.classList._s = new Set(String(v).split(/\s+/).filter(Boolean));
  }
  /* As in a real DOM, text is a child node: reconcile() in dom.js walks
     childNodes and keeps a text node it can update in place. */
  get textContent() { return textOf(this); }
  set textContent(v) {
    for (const c of this.children) PARENT.delete(c);
    this.children = [];
    if (v !== '') this.append(doc.createTextNode(v));
  }
  get nodeType() { return 1; }
  get parentNode() { return PARENT.get(this) || null; }
  get childNodes() { return this.children; }
  replaceWith(n) {
    const p = PARENT.get(this);
    if (!p) return;
    const prev = PARENT.get(n);
    if (prev && prev !== p) prev.children.splice(prev.children.indexOf(n), 1);
    p.children[p.children.indexOf(this)] = n;
    PARENT.set(n, p);
    PARENT.delete(this);
  }
  /* A string appended is a text node, as in a real DOM. */
  append(...n) {
    for (const y of n) {
      const x = typeof y === 'string' ? doc.createTextNode(y) : y;
      const prev = x && typeof x === 'object' ? PARENT.get(x) : null;
      if (prev && prev.children.includes(x)) prev.children.splice(prev.children.indexOf(x), 1);
      this.children.push(x);
      if (x && typeof x === 'object') PARENT.set(x, this);
      if (this.tagName === 'select' && x.tagName === 'option') this.options.push(x);
    }
  }
  appendChild(n) { this.append(n); }
  remove() {
    const p = PARENT.get(this);
    if (p && p.children.includes(this)) p.children.splice(p.children.indexOf(this), 1);
    PARENT.delete(this);
  }
  setAttribute(k, v) { this.attrs[k] = v; }
  getAttribute(k) { return this.attrs[k] ?? null; }
  removeAttribute(k) { delete this.attrs[k]; }
  addEventListener() {}
  click() {}
  focus() {}
  querySelector() { return null; }
  querySelectorAll() { return []; }
  get value() { return this._value ?? ''; }
  set value(v) { this._value = v; }
}

/* A text node: its own text, and the two moves reconcile() makes on it. */
class Text {
  constructor(t) { this.nodeType = 3; this.textContent = String(t); this.children = []; }
  remove() { El.prototype.remove.call(this); }
  replaceWith(n) { El.prototype.replaceWith.call(this, n); }
}

const byId = new Map();
const doc = {
  createElement: (t) => new El(t),
  createElementNS: (ns, t) => new El(t),
  createTextNode: (t) => new Text(t),
  querySelector: (sel) => {
    if (!byId.has(sel)) byId.set(sel, new El('div'));
    return byId.get(sel);
  },
  querySelectorAll: () => [],
  on: {},
  addEventListener(t, f) { (this.on[t] ||= []).push(f); },
  dispatchEvent(e) { for (const f of this.on[e.type] || []) f(e); return true; },
};
doc.documentElement = { dataset: {} };
doc.body = new El('body');
globalThis.document = doc;
globalThis.Event = class { constructor(t) { this.type = t; } };
globalThis.CustomEvent = globalThis.Event;
globalThis.location = { hostname: 'stick.example', href: '/', hash: '' };
globalThis.window = { addEventListener: () => {} };
globalThis.setInterval = () => 0;
globalThis.confirm = () => false;   /* the reset flow asks; nothing here clicks it */
/* The real URL class (updates.js parses links with it), plus the two blob stubs. */
globalThis.URL = Object.assign(NodeURL, { createObjectURL: () => 'blob:x', revokeObjectURL: () => {} });

/* --- fixtures: the repo's own data, shaped as the API returns it --------- */
function tsv(name, cols) {
  const out = [];
  for (const line of readFileSync(join(root, 'schema', name), 'utf8').split('\n')) {
    if (!line || line.startsWith('#') || line.startsWith('name\t')) continue;
    const f = line.split('\t');
    out.push(Object.fromEntries(cols.map((c, i) => [c, f[i] ?? ''])));
  }
  return out;
}
const SCHEMA = tsv('keys.tsv', ['name', 'store', 'address', 'section', 'type', 'apply', 'writable', 'common']);
const META = tsv('meta.tsv', ['name', 'label', 'help', 'options', 'depends', 'range']);
const CONS = tsv('consumers.tsv', ['name', 'apply', 'readers']);
const FEAT = tsv('features.tsv', ['mask', 'bit', 'feature', 'module']);
const SETT = tsv('settings.tsv', ['name', 'apply', 'action', 'pair', 'reader', 'note', 'unset', 'rare', 'empty']);
const VALUES = Object.fromEntries(SCHEMA.map((r) => [r.name, '1']));
/* Not a line with two tags: the stick tags VLAN 1. */
delete VALUES.VLAN_MANU_OUTER_VID;
delete VALUES.SVLAN_TPID_8100;

const API = {
  '/api/schema': SCHEMA, '/api/meta': META, '/api/consumers': CONS,
  '/api/values': VALUES, '/api/defaults': {}, '/api/baseline': [], '/api/features': FEAT,
  '/api/settings': SETT,
  '/api/hostlink': { supported: true, state: { setting: 'on', running: 'on', phase: 'steady', fallback: '0' },
                     safemode: null, link: '1', uptime: '300' },
  '/api/netaddr': { supported: false, state: {}, via: '192.168.0.1', peer: '192.168.0.50', uptime: '300' },
  '/api/identity-trial': { supported: false, status: {} },
  '/api/ntp': { now: 1760773930, ntp: null },
  '/api/status': { raw: 'RTK.0> gpon get onu-state\n  Operation State(O5)\n' },
  '/api/firmware': {
    running: 'ODI-260910-6861b53', confd: 'test', mem: '26 MB', build: {},
    defaultauth: false, switches: { 'omci-identity.on': false }, lanip_override: false, mgmt_vlan: true, outer_vid: true, own_line: true,
    env: { sw_active: '0', sw_commit: '0', sw_tryactive: '2',
           sw_version0: 'ODI-260910-6861b53', sw_version1: 'V1.0-220923' },
  },
};

/*
 * The OMCI fixtures are REAL device output, captured from sticks running the
 * same V1.0-220923 base ours do -- see scripts/fixtures/omci/README.md. That
 * matters more here than anywhere else in this file: the ME parser exists
 * purely to cope with a format that is inconsistent between tables, and a
 * fixture written to match the parser would test nothing.
 */
const fx = (f) => readFileSync(join(root, 'scripts/fixtures/omci', f), 'utf8');
const OMCI = {
  84: fx('84-VlanTagFilterData.txt'),
  171: fx('171-ExtVlanTagOperCfgData.txt'),
  7: fx('7-SWImage.txt'),
  131: fx('131-OltG.txt'),
  11: fx('11-EthUni-isp1.txt'),
  329: fx('329-VEIP-isp1.txt'),
  47: fx('47-MacBriPortCfgData-isp1.txt'),
};
const OMCI_ISP2_47 = fx('47-MacBriPortCfgData-isp2.txt');
const OMCI_ISP1_171 = fx('171-isp1.txt');

/*
 * ME 7 has no capture yet. The FRAME below is verified -- it is the one the two
 * real fixtures use -- but the attribute names are assumed, so this exercises
 * the comparison logic and NOT the claim that this firmware calls the attribute
 * "Version". scripts/capture-omci.sh settles that; until it has run, this is
 * labelled for what it is rather than filed beside the real captures.
 */
const ME7_SHAPED = [
  'XXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX', 'SWImage',
  'XXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX',
  '=================================',
  'EntityId: 0x0000', 'Version: V1.0-220923', 'IsActive: 1', 'IsCommitted: 1',
  '=================================', '',
].join('\n');
const OMCI_ASKED = [];
globalThis.fetch = async (path) => {
  const [key, qs] = String(path).split('?');
  if (key === '/api/omci') {
    const p = new URLSearchParams(qs || '');
    const v = p.get('cmd') === 'me' ? (OMCI[p.get('me')] ?? '')
      : p.get('cmd') === 'services' ? (OMCI.services ?? '')
        : p.get('cmd') === 'state' ? (OMCI.state ?? '') : p.get('cmd') === 'vlan' ? (OMCI.vlan ?? '') : p.get('what') === 'conn' ? (OMCI.conn ?? '') : '';
    OMCI_ASKED.push(p.get('me') || p.get('cmd'));
    /* A string is the dump; an object stands for the other answers of the
       route (a cut dump, an omcicli that timed out). */
    if (v && typeof v === 'object')
      return { ok: true, status: 200, json: async () => ({ raw: v.raw ?? '', ok: v.ok ?? true, truncated: !!v.truncated, error: v.error }) };
    return { ok: true, status: 200, json: async () => ({ raw: v, ok: true, truncated: false }) };
  }
  /* The two start-up bundles, made of the single routes so a check that
     swaps one of those sees it here too. */
  if (key === '/api/static') {
    const body = { defaults: API['/api/defaults'] };
    for (const k of ['schema', 'meta', 'consumers', 'settings', 'features', 'baseline']) body[k] = API['/api/' + k];
    return { ok: true, status: 200, json: async () => body };
  }
  if (key === '/api/init') {
    return { ok: true, status: 200, json: async () => ({
      values: API['/api/values'], firmware: API['/api/firmware'], hostlink: API['/api/hostlink'] }) };
  }
  /* The backup a restore saves before it writes: one with no file in it. */
  if (key === '/api/backup') {
    const bytes = new TextEncoder().encode('<!-- odi-files format=1 -->\n<Value Name="GPON_SN" Value="1"/>\n<!-- odi-end files=0 -->\n');
    return { ok: true, status: 200, arrayBuffer: async () => bytes.buffer, text: async () => '' };
  }
  if (!(key in API)) throw new Error('unexpected fetch: ' + key);
  return { ok: true, status: 200, json: async () => API[key] };
};

/* Child elements only: a list with nothing but a hint text renders no rows. */
const elementsOf = (n) => n.children.filter((c) => c.nodeType !== 3);
const textOf = (n) => (n.nodeType === 3 ? n.textContent
  : (n._text || '') + (n.children || []).map(textOf).join(''));

/* --- load the graph and render ------------------------------------------ */
let failed = 0;
const ok = (cond, what) => {
  console.log(`  ${cond ? 'ok  ' : 'FAIL'}  ${what}`);
  if (!cond) failed++;
};

const mods = ['dom', 'state', 'status', 'flow', 'overview', 'validate', 'expert', 'config', 'save', 'firmware',
              'omci', 'services', 'lanes', 'topology', 'mebrowser', 'phone', 'restore', 'backupfiles', 'crypto', 'l2', 'tools', 'hostlink', 'netaddr', 'identitytrial', 'updates', 'wizard', 'slotfile'];
for (const m of mods) {
  const mod = await import(join(root, 'web', `${m}.js`));
  ok(Object.keys(mod).length > 0, `${m}.js loads and exports something`);
}

const { S } = await import(join(root, 'web', 'state.js'));
const { renderConfig, renderAll, renderDeviceNameFallback } = await import(join(root, 'web', 'config.js'));
const { valueProblem, fixedMeParse, fixedMeSerialise, fixedMeRowProblems } = await import(join(root, 'web', 'validate.js'));
const { renderFixedMeEditor } = await import(join(root, 'web', 'expert.js'));
const { renderStatus } = await import(join(root, 'web', 'status.js'));

S.SCHEMA = SCHEMA;
S.VALUES = VALUES;
for (const m of META) S.META[m.name] = m;
for (const c of CONS) S.CONS[c.name] = c;
for (const f of FEAT) (S.FEATURES[f.mask] ||= []).push(f);

renderConfig('#sections', S.SCHEMA, '', true);
ok(elementsOf(doc.querySelector('#sections')).length > 0, 'the stock-keys list renders rows');
renderConfig('#set-line', S.SCHEMA.filter((r) => r.common === 'yes'), '');
ok(elementsOf(doc.querySelector('#set-line')).length > 0, 'a Config subtab renders rows');

const vlan = SCHEMA.find((r) => r.name === 'VLAN_MANU_TAG_VID');
ok(valueProblem(vlan, '99999') !== null, 'an out-of-range VLAN is rejected');
ok(valueProblem(vlan, '100') === null, 'an in-range VLAN is accepted');
const ip = SCHEMA.find((r) => r.name === 'LAN_IP_ADDR');
ok(valueProblem(ip, '1.2.3.999') !== null, 'a bad octet is rejected');

/* The shared table of what every input accepts and refuses: scripts/smoke.sh
   posts the same rows to the daemon, so a rule cannot change in one layer. */
{
  const V = await import(join(root, 'web', 'validate.js'));
  const rows = readFileSync(join(root, 'scripts', 'fixtures', 'validation-vectors.tsv'), 'utf8')
    .split('\n').filter((l) => l && !l[0].match(/[#]/)).map((l) => l.split('\t'))
    .filter((r) => r[0] !== 'kind');
  const dec = (x) => decodeURIComponent(x.replace(/\+/g, ' '));
  const lines = [];
  const hostNames = [];
  let seen = 0;
  /* The gateway of a route is judged against the management addresses, so the
     table is run against the stock ones, which scripts/smoke.sh stores before
     it posts the same rows. */
  const heldLan = { ...S.VALUES };
  Object.assign(S.VALUES, { LAN_IP_ADDR: '192.168.1.1', LAN_SUBNET: '255.255.255.0', LAN_ENABLE_IP2: '0',
    LAN_IP_ADDR2: '', LAN_SUBNET2: '255.255.255.0', LAN_ROUTES: '', DNS_SERVERS: '' });
  for (const [kind, name, value, expect] of rows) {
    const raw = dec(value);
    let bad;
    if (kind === 'key') {
      const row = SCHEMA.find((r) => r.name === name);
      bad = row ? V.valueProblem(row, raw) : 'no such key in the schema';
    } else if (kind === 'password') bad = V.passwordProblem(dec(name), raw);
    else if (kind === 'sshkey') {
      bad = V.sshKeyProblem(raw, lines);
      if (!bad) lines.push(raw);
    } else if (kind === 'hostname') {
      bad = V.hostNameProblem(raw, hostNames);
      if (!bad) hostNames.push(raw.toLowerCase());
    } else if (kind === 'ping') bad = V.pingProblem(raw);
    else if (kind === 'me') bad = V.meProblem(raw);
    else if (kind === 'entity') bad = V.entityProblem(raw);
    else bad = 'unknown kind ' + kind;
    seen++;
    /* The daemon keeps what it accepted, and a host name is judged against the
       DNS_SERVERS it holds: the table is read in order, so the page does too. */
    if (kind === 'key' && name === 'DNS_SERVERS' && bad === null) S.VALUES.DNS_SERVERS = raw;
    if ((bad === null) !== (expect === 'ok')) {
      ok(false, `vector ${kind} ${name} ${value.slice(0, 50)}: the page says ${bad === null ? 'ok' : bad}, the table says ${expect}`);
    }
  }
  Object.assign(S.VALUES, heldLan);
  ok(seen > 150, `${seen} validation vectors agree with the page`);

  /* Rules that read another key: the page judges them from the pending edits,
     then the stored values, as the daemon does from the request, then the store. */
  const { EDITS } = await import(join(root, 'web', 'state.js'));
  const ip2 = SCHEMA.find((r) => r.name === 'LAN_IP_ADDR2');
  const en2 = SCHEMA.find((r) => r.name === 'LAN_ENABLE_IP2');
  const was = { ...S.VALUES };
  S.VALUES.LAN_IP_ADDR = '192.168.1.1';
  S.VALUES.LAN_ENABLE_IP2 = '0';
  ok(V.valueProblem(ip2, '192.168.1.1') === null, 'the second address may equal the first while it is off');
  EDITS.set('LAN_ENABLE_IP2', '1');
  ok(V.valueProblem(ip2, '192.168.1.1') !== null, 'the second address may not equal the first while it is on');
  ok(V.valueProblem(ip2, '192.168.100.1') === null, 'a different second address is fine');
  EDITS.set('LAN_IP_ADDR2', '192.168.1.1');
  ok(V.valueProblem(en2, '1') !== null, 'turning the second address on with it equal to the first is refused');
  EDITS.clear();
  Object.assign(S.VALUES, was);

  ok(V.tarProblem(new Uint8Array(512)) !== null, 'a header of zeros is not a tar archive');
  const th = new Uint8Array(512);
  th[0] = 0x61;
  th.set([0x75, 0x73, 0x74, 0x61, 0x72], 257);
  ok(V.tarProblem(th) === null, 'a 512-byte header with ustar at 257 is a tar archive');
  ok(V.tarProblem(th.slice(0, 300)) !== null, 'a short file is not a tar archive');
  ok(V.uploadSizeProblem(0) !== null && V.uploadSizeProblem(V.UPLOAD_MAX + 1) !== null
     && V.uploadSizeProblem(V.UPLOAD_MAX) === null, 'the upload size limit is 6 MiB, and empty is refused');
  ok(V.passwordProblem('admin', 'secret1', 'secret2') !== null, 'a repeated password that differs is refused');
  ok(V.passwordProblem('admin', 'secret1', 'secret1') === null, 'a repeated password that matches is fine');
}

renderStatus(API['/api/status'].raw);
ok(true, 'renderStatus runs against a diag capture');
{
  const done = () => doc.querySelector('#ladder').children.map((li) => (li.classList.contains('done') ? 1 : 0)).join('');
  const at = (n) => { renderStatus(`RTK.0> gpon get onu-state\n  Operation State(O${n})\n`); return done(); };
  ok(at(5) === '11110' && at(7) === '00000' && at(6) === '00000', 'ladder: O6 and O7 do not show the steps as done');
  renderStatus(API['/api/status'].raw);
}
{
  const { fail, clearFail } = await import(join(root, 'web', 'dom.js'));
  const box = doc.querySelector('#err');
  fail(new Error('/api/status: no answer'), 'poll');
  ok(!box.hidden, 'error box: a failed poll shows it');
  clearFail('firmware');
  ok(!box.hidden, 'error box: another request that works does not take it off');
  clearFail('poll');
  ok(box.hidden === true, 'error box: the next good poll takes it off');
  fail(new Error('no answer'));
  fail(new Error('no answer'), 'poll');
  clearFail('poll');
  ok(!box.hidden && box.textContent === 'no answer', 'error box: an error of the page load stays, also one with the same words');
  fail(new Error('another'), 'poll');
  fail(new Error('another'), 'poll');
  ok(box.textContent === 'another', 'error box: the newest error is the one shown');
  clearFail('poll');
  ok(!box.hidden && box.textContent === 'no answer', 'error box: and the one before it comes back, however often the poll failed');
  clearFail('page');
  ok(box.hidden === true, 'error box: hidden once none stands');
  box.hidden = true;
  box.textContent = '';
}

/* The near-edge band scales with the window. A fixed 3 dB was more than half
   the 4.5 dB launch window and flagged a healthy +2.15 dBm transmitter. */
{
  const { OPTICS, tight } = await import(join(root, 'web', 'status.js'));
  ok(Math.abs(tight(OPTICS.tx) - 0.72) < 0.01 && Math.abs(tight(OPTICS.rx) - 3.04) < 0.01,
     'near the edge is 16% of each window: 0.72 dB tx, 3.04 dB rx');
  const tx = (v) => `RTK.0> pon get transceiver tx-power\n  Tx Power : ${v} dBm\n`;
  renderStatus(tx('2.15'));
  ok(doc.querySelector('#tx').className === 'meter v-ok', 'a +2.15 dBm transmitter is in window, not near the edge');
  renderStatus(tx('0.9'));
  ok(doc.querySelector('#tx').className === 'meter v-warn', 'and +0.9 dBm, 0.4 dB off the minimum, is near it');
  renderStatus(tx('0.2'));
  ok(doc.querySelector('#tx').className === 'meter v-bad', 'and +0.2 dBm is out of the window');
}

/* --- the chip temperature: the Status row and the header bar ------------- */
{
  const raw = API['/api/status'].raw;
  const row = () => textOf(doc.querySelector('#stick'));
  const chipDd = () => { const kids = doc.querySelector('#stick').children; const i = kids.findIndex((d) => textOf(d) === 'Chip temperature (SoC)'); return kids[i + 1]; };
  const bar = doc.querySelector('#chipbanner');
  renderStatus(raw);
  ok(row() === '' && doc.querySelector('#stickblock').hidden === true && bar.hidden === true,
     'chip temp: an image without the sensor shows no Stick block, no bar and no help');
  renderStatus(raw, { celsius: 71.3 });
  ok(row() === 'Chip temperature (SoC)71.3 °C' && bar.hidden === true && doc.querySelector('#stickblock').hidden === false
     && !/Chip temperature/.test(textOf(doc.querySelector('#env'))),
     'chip temp: the temperature alone is a plain number, in the Stick block with the help, not among the transceiver rows');
  renderStatus(raw, { celsius: 71.3, max: 95, crit: 110, max_alarm: false, crit_alarm: false });
  ok(textOf(chipDd()) === '71.3 °C' && chipDd().className === 'num' && bar.hidden === true, 'chip temp: normal is the number and nothing else');
  renderStatus(raw, { celsius: 96.4, max: 95, crit: 110, max_alarm: true, crit_alarm: false });
  const dd = chipDd();
  ok(textOf(dd) === '96.4 °C, above the warning limit (95 °C)' && dd.className === 'warn' && bar.hidden === true,
     'chip temp: the warning alarm styles the row and says the limit, without a bar');
  renderStatus(raw, { celsius: 112, max: 95, crit: 110, max_alarm: true, crit_alarm: true });
  ok(bar.hidden === false
     && /id="chipbanner" class="trial hot"/.test(readFileSync(join(root, 'web', 'index.html'), 'utf8'))
     && textOf(doc.querySelector('#chip-text')) === 'The chip is very hot (112 °C, limit 110 °C). Check the airflow around the router\'s SFP cage.',
     'chip temp: the critical alarm raises the header bar with the reading and the limit');
  ok(/<a id="chip-open" class="button" href="#status">/.test(readFileSync(join(root, 'web', 'index.html'), 'utf8')),
     'chip temp: the bar action carries the shared button class, as the other bars do');
  renderStatus(raw, { celsius: 112, crit_alarm: true });
  ok(textOf(doc.querySelector('#chip-text')).startsWith('The chip is very hot (112 °C). '),
     'chip temp: an alarm with no limit reported leaves the limit out');
  renderStatus(raw, { celsius: 80, max: 95, crit: 110, max_alarm: false, crit_alarm: false });
  ok(bar.hidden === true, 'chip temp: the bar goes when the alarm clears');
}

/* --- the bias current and the uptime ------------------------------------- */
{
  const { upFor } = await import(join(root, 'web', 'status.js'));
  ok(upFor(undefined) === null && upFor('') === null && upFor('12.5') === null && upFor('x') === null,
     'uptime: no member, or not whole seconds, is no row');
  ok(upFor('42') === 'under a minute' && upFor('600') === '10 min' && upFor('14105') === '3 h 55 min'
     && upFor('273600') === '3 d 4 h 0 min', 'uptime: days, hours and minutes, to the minute');
  const env = () => textOf(doc.querySelector('#env'));
  renderStatus('RTK.0> pon get transceiver bias-current\nBias Current: 14.050000 mA\n');
  ok(/Bias current14\.1 mA/.test(env()), 'bias: the diag reading, one decimal, among the transceiver rows');
  renderStatus('RTK.0> gpon get onu-state\n  Operation State(O5)\n');
  ok(/Bias current\u2014/.test(env()), 'bias: a dash when diag gave none');
  renderStatus('', null, { uptime: '14105' });
  ok(textOf(doc.querySelector('#stick')) === 'Uptime3 h 55 min' && doc.querySelector('#stickblock').hidden === false,
     'uptime: shows the Stick block without the chip sensor');
  renderStatus('', { celsius: 52.4 }, { uptime: '14105' });
  ok(textOf(doc.querySelector('#stick')) === 'Uptime3 h 55 minChip temperature (SoC)52.4 \u00b0C',
     'uptime: first in the Stick block, the chip temperature under it');
}

/* --- why the previous boot ended (odi-oss /proc/odi_ramlog_prev) --------- */
{
  const { renderStatus, prevBoot, lastDrop } = await import(join(root, 'web', 'status.js'));
  const pb = (r) => `boot=30 slot=1 build=v1.19.0 crumb=TICK/15028 reason=${r}`;
  ok(prevBoot(undefined) === null && prevBoot('') === null && prevBoot('boot=3 slot=1') === null,
     'prev boot: no member, or a line without reason=, is no row');
  ok(prevBoot('none (page A magic 0x00000000, page B magic 0x00000000) reason=power')[0] === 'Power loss or cold start',
     'prev boot: DRAM lost its contents reads as a power loss');
  ok(prevBoot(pb('reboot'))[0] === 'Restart' && prevBoot(pb('reboot'))[1] === '',
     'prev boot: a reboot command is plain, not a warning');
  ok(prevBoot(pb('wdt_client:omcid')).join('|') === 'Watchdog: omcid stopped answering|warn',
     'prev boot: a watchdog client names the service that missed its deadline');
  ok(prevBoot(pb('wdt_userland')).join('|') === 'Watchdog: the boot was not confirmed|warn'
     && prevBoot(pb('panic'))[1] === 'bad' && prevBoot(pb('unknown'))[1] === 'warn',
     'prev boot: watchdog and unknown warn, panic is bad');
  {
    /* Every name the page knows, with its text and class: a reason that
       lost its text or its colour would pass the cases above. */
    const want = [
      ['power', 'Power loss or cold start', ''], ['reboot', 'Restart', ''],
      ['halt', 'Halt', ''], ['poweroff', 'Power off', ''],
      ['panic', 'Kernel panic', 'bad'], ['oops', 'Kernel oops', 'bad'],
      ['wdt_client', 'Watchdog: a service stopped answering', 'warn'],
      ['wdt_mem', 'Watchdog: memory ran low', 'warn'],
      ['wdt_userland', 'Watchdog: the boot was not confirmed', 'warn'],
      ['wdt_cpu_rx', 'Watchdog: the CPU port stopped receiving', 'warn'],
      ['unknown', 'Unknown: a hang or an older image', 'warn'],
    ];
    const bad = want.filter(([r, t, c]) => (prevBoot(pb(r)) || []).join('|') !== `${t}|${c}`);
    ok(bad.length === 0, `prev boot: every known reason has its text and class${bad.length ? ` (not: ${bad.map((w) => w[0]).join(' ')})` : ''}`);
  }
  ok(prevBoot(pb('wdt_future:x')).join('|') === 'wdt_future: x|warn',
     'prev boot: a name this page does not know is shown as the kernel wrote it');
  ok(prevBoot('no metadata block (an older image) crumb=TICK/9 reason=wdt_client:svc-1.x').join('|')
     === 'Watchdog: svc-1.x stopped answering|warn',
     'prev boot: the older-image form, with every character the kernel lets through in a name');
  ok(prevBoot(pb('constructor')).join('|') === 'constructor|warn' && prevBoot(pb('__proto__'))[0] === '__proto__',
     'prev boot: a name that is an Object property is still shown as written');
  renderStatus('', null, { prev_boot: pb('wdt_mem') });
  const row = doc.querySelector('#stick');
  ok(textOf(row) === 'Last restartWatchdog: memory ran low' && doc.querySelector('#stickblock').hidden === false,
     'prev boot: alone, it still shows the Stick block');
  renderStatus('', null, { uptime: '600', prev_boot: pb('reboot') });
  ok(textOf(row) === 'Uptime10 minLast restartRestart', 'prev boot: under the uptime');
  const lineup = () => doc.querySelector('#lineup');
  const o5 = 'RTK.0> gpon get onu-state\n  Operation State(O5)\n';
  renderStatus(o5, null, { in_state_s: '11520' });
  ok(textOf(lineup()) === 'Line up3 h 12 min' && lineup().hidden === false,
     'line up: in O5, the time since the line last came up');
  renderStatus('RTK.0> gpon get onu-state\nONU state: Standby State(O2) \n\r', null, { in_state_s: '75' });
  ok(textOf(lineup()) === 'In O21 min', 'line up: outside O5, named by the state it times');
  renderStatus(o5, null, { uptime: '14105' });
  ok(lineup().hidden === true && textOf(lineup()) === '', 'line up: no member, no row');
  renderStatus('', null, { in_state_s: '600' });
  ok(lineup().hidden === true, 'line up: no state from diag, no row');

  /* The last drop: one row, from seconds of uptime and the browser clock. */
  const now = new Date(2026, 9, 14, 15, 0, 0).getTime();
  const at = (h, m, day = 14) => new Date(2026, 9, day, h, m).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  const drop = (d, state = 'O5', more = {}) =>
    lastDrop(state, { uptime: '100000', in_state_s: '100', last_drop: d, ...more }, now);
  const los = { at: '96520', cause: 'los', back_ms: '12040' };
  ok(drop(los) === at(14, 2) + ' today, light lost, back after 12 s', 'last drop: time, cause, how long');
  ok(drop({ ...los, at: '10000' }) === new Date(now - 90000000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
     + ' yesterday, light lost, back after 12 s', 'last drop: the day before');
  ok(drop({ ...los, at: '96520', back_ms: '200' }).endsWith('back after under a second'), 'last drop: a blink');
  ok(drop({ ...los, back_ms: '125000' }).endsWith('back after 2 min 5 s'), 'last drop: minutes');
  ok(drop({ at: '96520', cause: 'los', o5_s: '3000' }).endsWith('light lost, back after 8 min'),
     'last drop: back after the record closed, from the time in O5');
  /* The state from diag is older than the drop record here: in_state_s is the time in O6. */
  ok(drop({ at: '99999', cause: 'los' }, 'O5', { in_state_s: '0' }) === at(14, 59) + ' today, light lost',
     'last drop: a line that dropped while the answer was built is not said to be back');
  ok(drop({ at: '96520', cause: 'deactivate_onu_id', then: 'los', back_ms: '18772' }).endsWith('the OLT deactivated the stick, then the light was lost, back after 19 s'),
    'a fibre pulled slowly names the light too');
  ok(drop({ at: '96520', cause: 'deactivate_onu_id' }, 'O2').endsWith('the OLT deactivated the stick, not back yet'),
     'last drop: still out of O5');
  ok(drop({ at: '96520', cause: 'brand_new' }, null) === at(14, 2) + ' today, cause not known',
     'last drop: an unknown cause, and no state says nothing about the return');
  ok(drop({ at: '96520', cause: 'gponact' }, null) === at(14, 2) + ' today, restarted on the stick'
     && drop({ at: '96520', cause: 'gponhold' }, null) === at(14, 2) + ' today, stopped on the stick',
     'last drop: the other verbs that leave O5 are named');
  ok(drop({ at: '96520', cause: 'no_grants' }, null) === at(14, 2) + ' today, the OLT gave no upload time',
     'last drop: no grants does not claim there ever were any');
  ok(drop({ at: '96520', cause: 'los', again: '1' }) === at(14, 2) + ' today, light lost, and it dropped again after that',
     'last drop: later drops not in the record give no duration');
  ok(drop('none') === 'None since the stick restarted', 'last drop: none');
  ok(drop(undefined) === null && drop(los, 'O5', { uptime: undefined }) === null, 'last drop: no member, no row');
  renderStatus(o5, null, { in_state_s: '100', uptime: '100000', last_drop: los });
  ok(textOf(lineup()).startsWith('Line up1 minLast drop') && textOf(lineup()).endsWith('light lost, back after 12 s')
     && !lineup().querySelector('.bad, .warn'), 'last drop: under Line up, in no alarm colour');
  renderStatus('', null, { last_drop: 'none' });
  ok(textOf(lineup()) === 'Last dropNone since the stick restarted' && lineup().hidden === false,
     'last drop: shown without the line up row');
}

/* --- the stick diagram of the Status tab (overview.js) ------------ */
{
  const raw = 'RTK.0> pon get transceiver rx-power\n  Rx Power : -18.42 dBm\n'
    + 'RTK.0> pon get transceiver tx-power\n  Tx Power : 2.15 dBm\n'
    + 'RTK.0> pon get transceiver temperature\n  Temperature : 45.50 C\n'
    + 'RTK.0> gpon get onu-state\n  Operation State(O5)\n'
    + 'RTK.0> mib dump counter port all\nPort: 2\nifInOctets      :   1000000\nifOutOctets     :    500000\n';
  const raw2 = raw.replace('1000000', '1300000').replace('500000', '560000');
  const st = (cpu) => ({ raw, cpu, mem_total: '   27508 kB', mem_avail: '   14792 kB',
    onu_id: '13', host_link: '1\n', host_mode: '2500basex' });
  const ov = () => textOf(doc.querySelector('#overview'));
  const realNow = Date.now;
  let t = 1000000;
  Date.now = () => t;
  {
    /* The colour of the header pill is the one of the headline. */
    const { lineFacts, renderLinkCheck } = await import(join(root, 'web', 'status.js'));
    const { linkCheck, trackLink } = await import(join(root, 'web', 'linkcheck.js'));
    const pill = (rx, st = 'O5', los = 'clear') => {
      const answer = raw.replace('-18.42', rx).replace('(O5)', '(' + st + ')')
        + 'RTK.0> gpon get alarm-status\n  LOS Alarm         : ' + los + '\n';
      renderStatus(answer, null, null);
      renderLinkCheck(linkCheck(trackLink(null, { facts: lineFacts(answer), st: {}, ports: null, at: t }).f));
      return [doc.querySelector('#linepill').className, doc.querySelector('#answer').className].join('|');
    };
    ok(pill('-18.42') === 'linepill ok|answer good' && pill('-28.10') === 'linepill warn|answer warn',
       'pill: green in O5, yellow in O5 with light outside the window, as the headline');
    ok(pill('-25.00') === 'linepill warn|answer good'
       && /^Connected to your ISP, receive level near the edge of the window\. See Status\.$/.test(doc.querySelector('#linepill').title),
       'pill: yellow with a level near the edge, which the headline does not mention');
    ok(pill('-18.42', 'O3') === 'linepill warn|answer warn', 'pill: yellow during a normal registration, as the headline');
    ok(pill('-40.00', 'O1', 'raise') === 'linepill bad|answer bad', 'pill: red without light, as the headline');
    pill('-18.42', 'O3');
    renderStatus(raw.replace('(O5)', '(O3)'), null, null);
    ok(doc.querySelector('#linepill').className === 'linepill warn', 'pill: the next poll keeps the colour of the headline until it changes');
    ok(/\.ladder li\.here:not\(:last-child\) \{ background: var\(--yellow\)/.test(readFileSync(join(root, 'web', 'style.css'), 'utf8')),
       'ladder: only O5 is green');
    /* The fake DOM answers a selector with a node of its own: `repainted` is
       what the headline writes, `built` what the drawing itself puts there. */
    const repainted = () => doc.querySelector('#overview .ov-gpon .dot').className;
    const built = () => doc.querySelector('#overview').children[2].children[2].children[3].children[0].children[0].className;
    const poll = (st) => { renderStatus(raw.replace('(O5)', '(' + st + ')'), null, null); return built(); };
    pill('-18.42', 'O3');
    ok(repainted() === 'dot warn' && poll('O3') === 'dot warn',
       'overview: the GPON dot is yellow during a normal registration, as the headline');
    pill('-40.00', 'O1', 'raise');
    ok(repainted() === 'dot bad' && poll('O1') === 'dot bad', 'overview: the GPON dot is red when the headline is');
    pill('-18.42');
    ok(repainted() === 'dot ok' && poll('O5') === 'dot ok', 'overview: the GPON dot is green in O5');
    pill('-28.10');
    ok(/but the light is weak\. See Status\.$/.test(doc.querySelector('#linepill').title), 'pill: its tooltip says the headline');
  }
  renderStatus(raw, { celsius: 52.4 }, st('100 0 100 800 0 0 0 0 0 0'));
  ok(/Fibre−18\.4dBm/.test(ov()) && /Laser 2\.15 dBm/.test(ov()) && /Module 45\.5 °C/.test(ov())
     && /O5 In service/.test(ov()) && /ONU-ID 13/.test(ov()) && /14\.4 MiB free/.test(ov())
     && /SoC 52 °C/.test(ov()) && /2\.5G \(2500BASE-X\)/.test(ov()) && /Linked/.test(ov()),
     'overview: every part shows its figure from one /api/status answer');
  ok(/Light in2\.15dBmLight out/.test(ov()), 'overview: the fibre names both directions, light in and light out');
  ok(/CPUmeasuring/.test(ov()) && /↓ measuring/.test(ov()), 'overview: CPU and rates wait for a second poll');
  t += 10000;
  renderStatus(raw2, null, st('150 0 150 900 0 0 0 0 0 0'));
  ok(/50 % busy/.test(ov()), 'overview: CPU busy is the non-idle share between two polls');
  ok(/↓ 240 kbit\/s/.test(ov()) && /↑ 48\.0 kbit\/s/.test(ov()),
     'overview: the switch rates are the fibre port deltas, down what it receives, up what it sends');
  {
    const line = doc.querySelector('#overview').children[1];
    ok(line.className === 'ov-line ov-glass flowing' && textOf(line) === '\u2193 240 kbit/s\u2191 48.0 kbit/s',
       'overview: in service the fibre line moves and carries the two rates of the fibre side');
  }
  {
    const line = () => doc.querySelector('#overview').children[1].className;
    const optics = () => doc.querySelector('#overview').children[2].children[1].children[0].children[0].className;
    const alarm = (v) => raw + 'RTK.0> gpon get alarm-status\n  LOS Alarm         : ' + v + '\n';
    renderStatus(alarm('clear'), null, null);
    ok(line() === 'ov-line ov-glass flowing' && optics() === 'dot ok', 'overview: with signal the line carries light and the optics dot is green');
    renderStatus(alarm('raise'), null, null);
    ok(line() === 'ov-line ov-glass dark' && optics() === 'dot none', 'overview: with loss of signal the line is dark and the optics dot is not green');
    ok(/\.ov-glass\.dark \{ background: var\(--line-2\); \}/.test(readFileSync(join(root, 'web', 'style.css'), 'utf8')),
       'overview: a dark line is grey');
  }
  t += 10000;
  renderStatus(raw2, null, { raw: raw2, host_link: '0' });
  ok(/Memory—/.test(ov()) && /ONU-ID —/.test(ov()) && /No link/.test(ov()) && /CPUmeasuring/.test(ov()),
     'overview: a stock slot without those files shows dashes, and a host link down says so');

  /* A poll lays the new figures over the nodes on screen instead of
     rebuilding them, so a part keeps the keyboard focus across polls. */
  {
    const host = doc.querySelector('#overview');
    const cpuPart = () => host.children[2].children[2].children[1];
    renderStatus(raw, null, st('100 0 100 800 0 0 0 0 0 0'));
    const before = cpuPart();
    const envRow = doc.querySelector('#env').children[1];
    t += 10000;
    renderStatus(raw2, null, st('150 0 150 900 0 0 0 0 0 0'));
    ok(cpuPart() === before && before.dataset.k === 'ov-cpu' && /50 % busy/.test(textOf(before)),
       'overview: the next poll keeps the same part node and updates its figure in place');
    ok(doc.querySelector('#env').children[1] === envRow,
       'status: the transceiver rows are updated in place, not rebuilt');
  }
  {
    const { reconcile } = await import(join(root, 'web', 'dom.js'));
    const box = doc.createElement('div');
    const a = doc.createElement('button'); a.dataset.k = 'a';
    reconcile(box, a, doc.createElement('span'));
    const b = doc.createElement('button'); b.dataset.k = 'b';
    reconcile(box, b);
    ok(box.children.length === 1 && box.children[0] === b,
       'reconcile: a node with another data-k is replaced, extra nodes are removed');
  }

  /* Figures that stopped arriving are marked old: after a failed poll at
     once, after two polls without an answer by their age. */
  {
    const { markFresh, markFailed, checkStale, STALE_MS } = await import(join(root, 'web', 'status.js'));
    const rootData = doc.documentElement.dataset;
    const note = doc.querySelector('#stalenote');
    const pill = doc.querySelector('#linepill');
    doc.title = 'ODI DFP-34X-2C2';
    {
      /* A page of its own, to which the stick never answered. */
      const first = await import(join(root, 'web', 'status.js') + '?first');
      doc.querySelector('#lc-head').textContent = 'Reading the line';
      first.markFailed(t);
      ok(doc.querySelector('#lc-head').textContent === 'No answer from the stick' && !rootData.stale,
         'answer: a first poll that fails ends "Reading the line"');
    }
    markFresh(t);
    ok(!checkStale(t + 30000) && !rootData.stale && note.textContent === '',
       'stale: one poll still waiting for its answer does not mark the figures old');
    ok(checkStale(t + STALE_MS + 1) && rootData.stale === '1'
       && /^Not live\. The stick has not answered since .+\. The figures on this page are from then\. Last answer under a minute ago\.$/.test(note.textContent),
       'stale: two polls without an answer raise the bar and say since when');
    ok(pill.className === 'linepill stale' && pill.textContent === 'No answer',
       'stale: the header pill says No answer instead of the state and the level');
    ok(doc.title === 'No answer \u00b7 ODI DFP-34X-2C2', 'stale: the tab title says it too');
    const age = note.children[note.children.length - 1];
    ok(age.getAttribute('aria-hidden') === 'true', 'stale: the running age is not read out on every check');
    const said = textOf(note).replace(age.textContent, '');
    checkStale(t + 3 * 60000 + 1000);
    ok(age.textContent === 'Last answer 3 min ago.' && textOf(note).replace(age.textContent, '') === said,
       'stale: the age runs on, the spoken part keeps its text, so the live region speaks once');
    markFresh(t + 200000);
    ok(!rootData.stale && note.textContent === '' && doc.title === 'ODI DFP-34X-2C2',
       'stale: the next good answer clears it, leaves the live region empty in the page, restores the title');
    markFailed(t + 201000);
    ok(rootData.stale === '1' && /^Not live\./.test(note.textContent),
       'stale: a failed poll marks the figures old at once');
    ok(checkStale(t + 202000), 'stale: and they stay old until a good answer, whatever their age');
    const answered = 'RTK.0> gpon get onu-state\n  Operation State(O5)\n';
    markFailed(t + 205000);
    renderStatus(answered, null, null);
    ok(pill.className === 'linepill' && pill.title === '',
       'stale: the pill of the next answer does not carry the No answer headline');
    {
      const first = await import(join(root, 'web', 'status.js') + '?unanswered');
      first.markFailed(t);
      first.renderStatus(answered, null, null);
      ok(pill.className === 'linepill' && pill.title === '', 'stale: nor after a first poll that failed');
    }
    markFresh(t + 210000, 0);
    ok(!checkStale(t + 210000 + 30000),
       'stale: the age is measured on the clock it was given, not the wall clock it prints');

    /* The top of the view: the headline is a live region, written once a state. */
    const { linkCheck } = await import(join(root, 'web', 'linkcheck.js'));
    const { renderLinkCheck, renderRouterSay } = await import(join(root, 'web', 'status.js'));
    const base = { state: 'O5', los: false, rx: -18, gem: 2, omci: { mibSync: 3 }, traffic: { in: 1, out: 1 }, way: 'both', idle: 0 };
    const h = doc.querySelector('#lc-head'), box = doc.querySelector('#lc-finding'), router = doc.querySelector('#routersay');
    renderLinkCheck(linkCheck(base));
    renderRouterSay('set VLAN 12.');
    ok(h.textContent === 'The line is up' && h.getAttribute('aria-live') === 'polite' && doc.querySelector('#answer').className === 'answer good'
       && textOf(box) === 'Traffic passes both ways.' && !router.hidden && /^On your router: set VLAN 12\. See the services$/.test(textOf(router)),
       'answer: the headline, what it means and what to set on the router');
    let writes = 0;
    const own = Object.getOwnPropertyDescriptor(h, 'textContent');
    let text = h.textContent;
    Object.defineProperty(h, 'textContent', { configurable: true, get: () => text, set: (v) => { writes++; text = v; } });
    renderLinkCheck(linkCheck({ ...base, way: 'quiet' }));
    ok(writes === 0 && /Little traffic/.test(textOf(box)), 'answer: other words under the same headline do not say it again');
    renderLinkCheck(linkCheck({ ...base, los: true, rx: null, state: 'O1' }));
    ok(writes === 1 && text === 'No usable light on the fibre' && !doc.querySelector('#lc-help').hidden, 'answer: a new state is said once, with where to get help');
    markFailed(t + 211000);
    ok(text === 'No answer from the stick' && h.getAttribute('aria-live') === 'off' && /Check the fibre|connector/i.test(textOf(box)) && router.hidden,
       'answer: without an answer the bar speaks, what to check stays, the router line goes');
    markFresh(t + 212000);
    renderLinkCheck(linkCheck(base));
    markFailed(t + 213000);
    ok(textOf(box) === '' && text === 'No answer from the stick', 'answer: and nothing says that traffic passes');
    markFresh(t + 214000);
    renderLinkCheck(null);
    ok(doc.querySelector('#answer').hidden, 'answer: no headline for an image that reports too little');
    {
      const line = doc.querySelector('#statesay');
      const at = (state) => { renderStatus(raw.replace('(O5)', '(' + state + ')'), null, null); return line.hidden ? '' : line.textContent; };
      renderLinkCheck(linkCheck(base));
      const said = ['O1', 'O2', 'O3', 'O4', 'O6', 'O7'].map(at);
      ok(new Set(said).size === 6 && said.every((x) => /^The .*\.$/.test(x)) && !line.hidden,
         'state sentence: one each for O1 to O4, O6 and O7, beside the link check');
      ok(at('O5') === '' && line.hidden, 'state sentence: none in O5');
      ok(/serial numbers/.test(at('O3')) && /laser is off/.test(at('O7')), 'state sentence: it says what the stick does');
      at('O5');
      ok(/<ol class="ladder" id="ladder"[^>]*><\/ol>\s*<p class="statesay" id="statesay"/.test(readFileSync(join(root, 'web', 'index.html'), 'utf8')),
         'state sentence: under the ladder, outside what the link check hides');
    }
    if (own) Object.defineProperty(h, 'textContent', own); else delete h.textContent;
  }

  /* The PON load has a section of its own, not a line on the diagram: the
     whole PON beside the figures of this stick would read as this stick.
     The figure, the rate and a bar. */
  const half = 291456000;        /* 80000 frames (10 s) half full of idle, FEC on: 36432 bytes a frame */
  const pon = (sf, idle, fec) => ({ ...st('100 0 100 800 0 0 0 0 0 0'),
    ds_superframe: String(sf), ds_gem_idle: String(idle), ...(fec === undefined ? {} : { ds_fec: fec }) });
  const block = doc.querySelector('#ponblock');
  const host = doc.querySelector('#pon');
  const read = () => textOf(host.children[0]);
  const all = () => textOf(host);
  const fill = () => host.children.map((c) => c.children.find((x) => /^pon-fill/.test(x.className))).find(Boolean);
  ok(block.hidden === true && all() === '' && !/PON load|in use/.test(ov()),
     'pon load: no section without the counters (a stock slot, an older driver), and nothing on the diagram');
  t += 10000;
  renderStatus(raw, null, pon(1000, 5000000000, '1'));
  ok(block.hidden === false && read() === 'measuring' && !fill() && /0 %25 %50 %75 %100 %$/.test(all()),
     'pon load: the first poll has nothing to compare with: an empty bar with its scale');
  t += 10000;
  renderStatus(raw, null, pon(81000, 5000000000 + half, '1'));
  ok(read() === '≈ 50% of the downstream in use' && /≈ 1166 of 2332 Mbit\/s sent to all ONUs/.test(all()),
     'pon load: half the payload idle is 50 %, past 32 bits of idle frames, with the rate it stands for');
  ok(fill().style.width === '50%' && fill().className === 'pon-fill mid', 'pon load: the bar is filled to the figure');
  t += 10000;
  renderStatus(raw, null, pon(161000, 5000000000 + half + 571253760, '1'));
  ok(read() === '≈ 2.0% of the downstream in use' && /≈ 46\.6 of 2332 Mbit\/s/.test(all())
     && fill().style.width === '2%' && fill().className === 'pon-fill lo',
     'pon load: under 10 % it shows one decimal');
  t += 10000;
  renderStatus(raw, null, pon(241000, 5000000000 + 2 * half + 571253760, '0'));
  ok(read() === 'measuring' && !fill(), 'pon load: FEC changing between two polls gives no figure');
  t += 10000;
  renderStatus(raw, null, pon(321000, 5000000000 + 2 * half + 571253760 + 80000 * 7776, '0'));
  ok(/^≈ 0\.0%/.test(read()) && /of 2488 Mbit\/s/.test(all()), 'pon load: with FEC off the whole 38880 bytes count, all idle is 0 %');
  t += 10000;
  renderStatus(raw.replace('(O5)', '(O2)'), null, pon(401000, 5000000000 + 3 * half + 571253760 + 80000 * 7776, '0'));
  ok(block.hidden === false && read() === '—' && !fill(), 'pon load: outside O5 the section stays, with a dash');
  t += 10000;
  renderStatus(raw, null, pon(481000, 5000000000 + 4 * half + 571253760 + 80000 * 7776, '0'));
  ok(read() === 'measuring', 'pon load: and back in O5 it starts over');
  {
    /* The colour of the bar follows the figure as it is shown. */
    const cls = (pct) => {
      t += 10000;
      renderStatus(raw, null, pon(0, 0, '1'));
      t += 10000;
      renderStatus(raw, null, pon(80000, Math.round(80000 * 36432 * (1 - pct / 100) / 5), '1'));
      return fill().className;
    };
    ok(cls(49.4) === 'pon-fill lo' && cls(50) === 'pon-fill mid' && cls(79.4) === 'pon-fill mid'
       && cls(79.6) === 'pon-fill hi' && cls(80) === 'pon-fill hi',
       'pon load: blue under 50 %, yellow from 50 %, red from 80 %, by the figure shown');
  }
  {
    const { ponLoad } = await import(join(root, 'web', 'status.js'));
    const s = (sf, idle) => ({ ds_superframe: String(sf), ds_gem_idle: String(idle), ds_fec: '1' });
    ponLoad(null);
    ok(ponLoad(s(0x40000000 - 40000, 0)) === null, 'pon load: no figure without an earlier poll');
    t += 10000;
    ok(Math.abs(ponLoad(s(40000, half)).pct - 50) < 1e-9, 'pon load: the 30-bit frame counter wraps');
    t += 10000;
    ok(ponLoad(s(120000, half - 1)) === null, 'pon load: an idle count that went backwards (a reboot) gives no figure');
    t += 10000;
    ok(ponLoad(s(120000 + 800000, 2 * half)) === null,
       'pon load: more frames than the time between the polls allows (a re-lock) gives no figure');
    t += 10000;
    ok(ponLoad(s(120000 + 880000, 2 * half + 80000 * 8000)) === null,
       'pon load: more idle bytes than the frames hold gives no figure');
    t += 10000;
    ok(ponLoad({ ...s(120000 + 960000, 3 * half + 80000 * 8000), ds_gem_idle_sat: '1' }) === null,
       'pon load: an interval in which the idle register read full gives no figure');
    t += 10000;
    ok(Math.abs(ponLoad({ ...s(120000 + 1040000, 4 * half + 80000 * 8000), ds_gem_idle_sat: '1' }).pct - 50) < 1e-9,
       'pon load: an old saturation does not spoil later intervals');
    t += 10000;
    ok(ponLoad({ ds_superframe: '5', ds_gem_idle: 'x' }) === null && ponLoad(s(80005, half)) === null,
       'pon load: a member that is not a number starts over');
    ponLoad(null);
    /* The one-second refresh: reads a second apart against a driver that
       samples once a second. */
    const q = 8000 * 36432 / 5 / 2;   /* idle frames of one second at 50 % */
    ok(ponLoad(s(500000, 1000)) === null, 'pon load (1 s): the first read gives no figure');
    t += 1000;
    ok(Math.abs(ponLoad(s(508000, 1000 + q)).pct - 50) < 1e-9, 'pon load (1 s): one sample later, a figure');
    t += 1000;
    ok(Math.abs(ponLoad(s(508000, 1000 + q)).pct - 50) < 1e-9,
       'pon load (1 s): the same driver sample again keeps the last figure');
    t += 1000;
    ok(Math.abs(ponLoad(s(524000, 1000 + 3 * q)).pct - 50) < 1e-9,
       'pon load (1 s): two samples in a window measured from the read before still count');
    t += 1000;
    ok(Math.abs(ponLoad(s(540000, 1000 + 5 * q)).pct - 50) < 1e-9,
       'pon load (1 s): two driver samples between reads a second apart are not a re-lock');
    t += 1000;
    ok(ponLoad(s(540000 + 40000, 1000 + 10 * q)) === null,
       'pon load (1 s): five samples in a second (a re-lock) give no figure');
    ponLoad(null);
  }
  /* The one-second fibre rates from /api/ponload's octet counters. */
  {
    const { liveFibreRates } = await import(join(root, 'web', 'overview.js'));
    const o = (a, b) => ({ pon_in_octets: String(a), pon_out_octets: String(b) });
    liveFibreRates({});
    t += 20000;
    ok(liveFibreRates(o(1000000, 500000)) === null, 'live rates: the first read gives no figure');
    t += 1000;
    let r = liveFibreRates(o(1500000, 530000));
    ok(r && r.down === 500000 && r.up === 30000, 'live rates: a second later, bytes per second down and up');
    ok(textOf(doc.querySelector('#overview .ov-glass')) === '\u2193 4.00 Mbit/s\u2191 240 kbit/s',
       'live rates: the fibre line is drawn from it');
    t += 2000;
    r = liveFibreRates(o(2500000, 590000));
    ok(r && r.down === 500000 && r.up === 30000, 'live rates: a two second gap is divided by its length');
    t += 1000;
    ok(liveFibreRates(o(100, 590000)) === null, 'live rates: a counter that went backwards gives no figure');
    t += 1000;
    r = liveFibreRates(o(1100, 591000));
    ok(r && r.down === 1000 && r.up === 1000, 'live rates: and the next read measures from the backwards one');
    t += 30000;
    ok(liveFibreRates(o(5000, 595000)) === null, 'live rates: a gap of 30 s (tab in the background) gives no figure');
    t += 1000;
    ok(liveFibreRates({ ok: true }) === null, 'live rates: members absent give no figure');
    t += 1000;
    ok(liveFibreRates(o(6000, 596000)) === null, 'live rates: and the read after absent members starts over');
    t += 1000;
    liveFibreRates(o('18446744073709550615', 0));
    t += 1000;
    r = liveFibreRates(o('18446744073709551615', 0));
    ok(r && r.down === 1000, 'live rates: a counter above 2^53 is read whole');
    liveFibreRates({});
  }
  /* Errors and drops: totals from /api/ponload, subtracted in the page. */
  {
    const { renderErrors, errForget, errCountFromNow, errShowRate, errShowAll, renderStatus: status } = await import(join(root, 'web', 'status.js'));
    const q = (id) => doc.querySelector(id);
    const rows = () => q('#errrows').children.filter((r) => !r.classList.contains('err-group'));
    const row = (k) => { const r = rows().find((n) => n.dataset.k === k); return r && r.children.slice(1).map(textOf).join('|'); };
    const zero = { ds_bip_err: '0', ds_fec_uncorr: '0', ds_fec_corr: '0', host_discards: '0', host_drop_events: '0',
      host_pause_tx: '0', host_pause_rx: '0', pon_discards: '0', pon_drop_events: '0' };
    let up = 1000, sf = 0;
    const tick = (o, secs = 1) => { t += secs * 1000; up += secs; sf += secs * 8000; renderErrors({ ...zero, ...o, uptime: String(up), ds_superframe: String(sf), ds_fec: '1' }); };
    errForget();
    renderErrors({ ok: true });
    ok(q('#errblock').hidden === true, 'errors: no card without any counter');
    /* style.css puts the two traffic cards side by side by this neighbour rule. */
    ok(/<\/section>\s*(<!--.*?-->\s*)?<div class="traffic">/.test(readFileSync(join(root, 'web', 'index.html'), 'utf8').split('id="errblock"')[1] || '')
       && readFileSync(join(root, 'web', 'style.css'), 'utf8').split('#errblock[hidden] + .traffic').length === 3,
       'errors: the traffic cards sit beside the card, and side by side without it');
    ok(/@media \(max-width: 720px\), \(min-width: 901px\) and \(max-width: 940px\) \{\s*#errrate \{ order: 1; \}/.test(readFileSync(join(root, 'web', 'style.css'), 'utf8')),
       'errors: in a narrow column Show per second wraps, not Count from now');
    tick({});
    ok(q('#errblock').hidden === false && rows().length === 0 && textOf(q('#errquiet')) === 'No errors or drops.'
       && q('#errtable').hidden === true && q('#errall').hidden === false, 'errors: all zero is one quiet line');
    errShowAll();
    ok(rows().length === 9 && row('pon_discards') === '0|\u2014', 'errors: show all lists every row');
    errShowAll();
    ok(rows().length === 0, 'errors: and hides the zero rows again');
    renderErrors({ ds_bip_err: '3' });
    ok(rows().length === 1 && row('ds_bip_err') === '3|\u2014' && q('#errall').hidden === true,
       'errors: a member that is absent has no row, never a zero one');
    errForget();
    tick({ host_pause_tx: '100', ds_bip_err: '5' });
    tick({ host_pause_tx: '130', ds_bip_err: '5' });
    ok(row('host_pause_tx') === '130|30' && row('ds_bip_err') === '5|0' && textOf(q('#errquiet')) === 'The other counters are zero.',
       'errors: totals and the increase per second');
    tick({ host_pause_tx: '730', ds_bip_err: '5' }, 60);
    ok(row('host_pause_tx') === '730|10', 'errors: a missed minute is divided by its length');
    tick({ ds_bip_err: '25', host_pause_tx: '730' });
    t += 1000; up += 1;
    renderErrors({ ...zero, ds_bip_err: '25', host_pause_tx: '730', uptime: String(up), ds_superframe: String(sf), ds_fec: '1' });
    ok(row('ds_bip_err') === '25|20', 'errors: a second read of one driver sample keeps the rate');
    errForget();
    tick({ ds_fec_corr: '18446744073709550000', pon_discards: '7' });
    errCountFromNow();
    ok(textOf(q('#errsincehead')) === 'Since then' && row('pon_discards') === '7|0' && q('#errrate').hidden === false,
       'errors: count from now starts every row at zero and keeps the totals');
    tick({ ds_fec_corr: '18446744073709551615', pon_discards: '9' });
    tick({ ds_fec_corr: '18446744073709551615', pon_discards: '12' });
    ok(row('pon_discards') === '12|5' && row('ds_fec_corr') === (18446744073709551615n).toLocaleString() + '|' + (1615n).toLocaleString(),
       'errors: the count since the button, whole above 2^53');
    let focused = false;
    q('#errcount').focus = () => { focused = true; };
    errShowRate();
    ok(focused, 'errors: the focus goes to Count from now when its neighbour hides');
    ok(textOf(q('#errsincehead')) === 'Per second' && row('pon_discards') === '12|3.0', 'errors: back to the rate');
    errForget();
    tick({ pon_discards: '4294967290' });
    errCountFromNow();
    tick({ pon_discards: '4' });
    ok(row('pon_discards') === '4|10' && !/restarted/.test(textOf(q('#errnote'))), 'errors: a 32-bit port counter that wrapped is not a restart');
    tick({ pon_discards: '2' });
    ok(textOf(q('#errnote')).startsWith('A counter started over, so the count from ') && textOf(q('#errsincehead')) === 'Per second'
       && row('pon_discards') === '2|\u2014', 'errors: a counter that fell drops the count and says so');
    errForget();
    tick({ pon_discards: '7' });
    t += 20000; up += 20;
    errCountFromNow();
    tick({ pon_discards: '500' });
    ok(row('pon_discards') === '500|0', 'errors: a press after a pause in the reads counts nothing from before it');
    tick({ pon_discards: '505' });
    ok(row('pon_discards') === '505|5', 'errors: and counts from the next read on');
    /* A late answer and the next one on its heels, then the press. */
    errForget();
    tick({ pon_discards: '7' });
    tick({ pon_discards: '107' }, 0.2);
    up = Math.round(up);
    errCountFromNow();
    ok(row('pon_discards') === '107|0', 'errors: count from now, right after two answers close together');
    tick({ pon_discards: '110' });
    ok(row('pon_discards') === '110|3', 'errors: what was already in the total does not come back into the count: ' + row('pon_discards'));
    errForget();
    tick({ pon_discards: '50' });
    errCountFromNow();
    up = 40;
    tick({ pon_discards: '60' });
    ok(textOf(q('#errnote')).startsWith('The stick restarted') && row('pon_discards') === '60|\u2014',
       'errors: an uptime that went back is a restart, even with larger counters');
    errForget();
    tick({ pon_discards: '50' });
    t += 600000;
    tick({ pon_discards: '60' });
    ok(textOf(q('#errnote')) === 'The stick restarted.', 'errors: an uptime that grew far less than the time passed is a restart');
    errForget();
    renderErrors({ ds_bip_err: '1', ds_fec: '0' });
    ok(q('#errfec').hidden === false && /FEC\) is off.*no new FEC blocks/.test(textOf(q('#errfec'))), 'errors: says when FEC is off');
    const alarms = (sfs) => 'RTK.0> gpon get alarm-status\nAlarm LOS, status: clear\nAlarm SF, status: ' + sfs + '\nAlarm SD, status: clear\n';
    status(alarms('clear'), null, {});
    ok(textOf(q('#erralarms')) === 'Signal quality alarms: none.', 'errors: the SF and SD alarms, clear');
    status(alarms('occur'), null, {});
    ok(textOf(q('#erralarms')).startsWith('Signal alarm raised: signal fail (SF).'), 'errors: a raised SF alarm');
    status('RTK.0> gpon get onu-state\nONU state: Initial State(O1)\n' + alarms('clear'), null, {});
    ok(q('#erralarms').hidden === true, 'errors: outside O5 the alarms are not said to be clear');
    errForget();
  }
  Date.now = realNow;
}

/* --- the path loss meter, from the PON-ID --------------------------------- */
{
  const { renderStatus, pathLoss } = await import(join(root, 'web', 'status.js'));
  const raw = (rx) => `RTK.0> pon get transceiver rx-power\n  Rx Power: ${rx}  dBm\n`
    + 'RTK.0> pon get transceiver tx-power\n  Tx Power: 1.835830  dBm\n';
  const loss = () => doc.querySelector('#loss');
  const part = (cls) => loss().children.find((c) => c.className === cls);
  const rxNotes = () => doc.querySelector('#rx').children.filter((c) => c.className === 'm-note').map(textOf);
  const pid = (cls, ext, tol) => ({ pon_id: `odn_class ${cls} reach_extender ${ext} tol ${tol} id 00112233445566 ms 5` });

  renderStatus(raw('-16.252517'), null, {});
  ok(loss().hidden === true && rxNotes().length === 1, 'path loss: no meter and no line without a PON-ID');
  renderStatus(raw('-16.252517'), null, pid(2, 0, 334));
  ok(loss().hidden === false && textOf(part('m-read')) === '19.7dB'
     && loss().className === 'meter v-ok' && textOf(part('m-note')) === 'Estimate. OLT sends 3.4 dBm, class B+: 13 to 28 dB'
     && !/0011223344/.test(textOf(loss())) && rxNotes().length === 1,
     'path loss: a meter with the class range as window, the launch power under it, no identifier');
  const dims = () => part('instrument').children.find((c) => c.className === 'm-dims').children;
  ok(dims().length === 2 && textOf(dims()[1]).startsWith('8.3 dB') && dims()[0].className === 'dim',
     'path loss: the margin to the class limit, and none to the minimum drawn as tight');
  ok(part('instrument').children[0].children.find((c) => /^win/.test(c.className)).className === 'win upper',
     'path loss: only the upper end of the window is a margin to watch');
  renderStatus(raw('-10.00'), null, pid(2, 0, 334));
  ok(loss().className === 'meter v-ok', 'path loss: near the class minimum is not near the edge');
  renderStatus(raw('-23.00'), null, pid(2, 0, 334));
  ok(loss().className === 'meter v-warn', 'path loss: near the class limit is near the edge');
  renderStatus(raw('-27.00'), null, pid(2, 0, 334));
  ok(loss().className === 'meter v-bad' && textOf(dims()[0]).startsWith('2.4 dB'),
     'path loss: over the class limit says by how much');
  renderStatus(raw('-16.00'), null, pid(2, 1, 300));
  ok(textOf(part('m-note')) === 'Estimate. Reach extender sends 0.0 dBm, class B+: 13 to 28 dB', 'path loss: a reach extender is named');
  renderStatus(raw('-17.00'), null, pid(9, 0, 300));
  ok(loss().hidden === true && rxNotes()[1] === 'Path loss about 17.0 dB (OLT sends 0.0 dBm)',
     'path loss: an unknown class gives a plain line, no window');
  ok(pathLoss(pid(2, 0, 65535), -17) === null && pathLoss({}, -17) === null && pathLoss(pid(2, 0, 334), null) === null
     && loss().hidden === true,
     'path loss: nothing without a launch power, a PON-ID or a receive reading');
}

/* --- the equalisation delay under Registration ---------------------------- */
{
  const { eqd } = await import(join(root, 'web', 'status.js'));
  const host = () => doc.querySelector('#ranging');
  const rows = () => host().children.map(textOf);
  const line = 'eqd_bits 283548 protection_path 0 min_resp_delay 0x00009132 multframe 2 inframe 9628';
  const at = (b) => ({ ranging: line.replace('283548', String(b)) });
  ok(eqd({ ranging: 'none' }) === null && host().hidden === true, 'eqd: hidden on ranging_time none');
  ok(eqd(at(283548)).bits === 283548 && host().hidden === false
     && rows().join('|') === 'EqD|283548 bit 227.9 µs',
     'eqd: the figure in bits and microseconds, also without localStorage');
  const store = new Map();
  globalThis.localStorage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)) };
  const day = Date.UTC(2026, 10, 12);
  const D = 86400000;
  ok(eqd(at(283549), day).from === null && rows().length === 2, 'eqd: no change on first sight');
  let r = eqd(at(283548), day + 1000);
  ok(r.base === 283549 && r.shown === false && rows().length === 2,
     'eqd: a bit or two after a reboot is kept quiet and does not move the settled figure');
  eqd(at(283427), day + D);
  ok(rows().join('|') === 'EqD|283427 bit 227.8 µs|Changed|−122 bit ≈ +10 m fibre, 2026-11-13',
     'eqd: a smaller figure equals more fibre, dated by when this browser first saw it');
  r = eqd(at(283428), day + 2 * D);
  ok(r.shown === true && r.base === 283427 && rows()[3] === '−122 bit ≈ +10 m fibre, 2026-11-13',
     'eqd: a bit of jitter after a change keeps the change and its day');
  store.clear();
  eqd(at(283548), day);
  for (const b of [283528, 283508]) eqd(at(b), day + D);
  ok(rows().length === 4 && rows()[3] === '−40 bit ≈ +3 m fibre, 2026-11-13',
     'eqd: steps under the threshold that add up to more are shown');
  eqd(at(283808), day + 3 * D);
  ok(rows()[3] === '+300 bit ≈ −25 m fibre, 2026-11-15', 'eqd: a larger figure equals less fibre');
  const before = store.get('odi-ui.eqd');
  ok(eqd({ ranging: line.replace('283548', '100000').replace('protection_path 0', 'protection_path 1') }, day) === null
     && host().hidden === true && store.get('odi-ui.eqd') === before,
     'eqd: a protection path figure is not shown and not kept');
  for (const bad of ['{"base":"x"}', '{"bits":283548,"prev":283427,"at":5}', '{"base":283548,"from":283427}',
                     '{"base":283548,"from":283427,"at":1e300}', '{"base":283548,"from":null,"at":5}', 'not json']) {
    store.set('odi-ui.eqd', bad);
    ok(eqd(at(283600), day).from === null && JSON.parse(store.get('odi-ui.eqd')).base === 283600,
       'eqd: a stored value that does not parse as the settled state starts over: ' + bad);
  }
  ok(eqd({}, day) === null && eqd({ ranging: 'eqd_bits x' }, day) === null, 'eqd: nothing without a figure');
  delete globalThis.localStorage;
}

/* --- the zones of the optics meters --------------------------------------- */
{
  const { renderStatus } = await import(join(root, 'web', 'status.js'));
  renderStatus('RTK.0> pon get transceiver rx-power\n  Rx Power : -16.40 dBm\n'
    + 'RTK.0> pon get transceiver tx-power\n  Tx Power : 1.87 dBm\n', null, {});
  const sc = (sel) => doc.querySelector(sel).children.find((c) => c.className === 'instrument').children[0].children;
  const by = (sel, cls) => sc(sel).find((c) => c.className === cls);
  ok(by('#rx', 'win').style['--t'] === '16%' && by('#tx', 'win').style['--t'] === '16%',
     'meter zones: the window carries the near-the-edge share its zones are drawn from');
  ok(Math.abs(parseFloat(by('#rx', 'out lo').style.width) - 100 * 3 / 26) < 0.01
     && Math.abs(parseFloat(by('#rx', 'out hi').style.width) - 100 * 4 / 26) < 0.01
     && Math.abs(parseFloat(by('#tx', 'out lo').style.width) - 100 * 3.5 / 11) < 0.01,
     'meter zones: both sides outside the window are marked, to the window limits');
}

/* --- the header bars are ordered by severity: red, yellow, blue ----------- */
{
  const html = readFileSync(join(root, 'web', 'index.html'), 'utf8');
  const head = html.slice(html.indexOf('<header'), html.indexOf('</header>'));
  const bars = [...head.matchAll(/<div id="(\w+)" class="trial([^"]*)"/g)]
    .map((m) => ({ id: m[1], rank: /\bhot\b/.test(m[2]) ? 0 : /\bupdate\b/.test(m[2]) ? 2 : 1 }));
  ok(bars.map((b) => b.id).join() === 'stalenote,chipbanner,trialbanner,idtrial,safebanner,reseedbanner,fallbackbanner,updatebanner',
     'bars: no answer, critical chip bar, then trial boot, ISP login trial, safe mode, recreated settings, fallback, then the release notice');
  ok(bars.every((b, i) => i === 0 || bars[i - 1].rank <= b.rank),
     'bars: red first, then the yellow stripes, then the blue notice, never the other way round');
  ok((head.match(/class="trial/g) || []).length === bars.length, 'bars: every header bar is in that list');
}

/* --- the stick clock under NTP_SERVER ------------------------------------ */
{
  const { ntpLine, parseTz } = await import(join(root, 'web', 'config.js'));
  const seen = Date.UTC(2026, 9, 18, 7, 52, 10) ;           /* browser: 2026-10-18 07:52:10 UTC */
  const at = (hms) => Date.UTC(2026, 9, 18, ...hms.split(':').map(Number)) / 1000;
  const synced = { event: 'step', time: String(at('07:41:00')), offset: '0.004', stratum: '2', last_sync: String(at('07:41:00')) };

  let p = ntpLine({ now: at('07:52:12'), ntp: synced }, seen, 'pool.ntp.org');
  ok(p.clock === 'Stick clock 2026-10-18 07:52:12 UTC, 2 s ahead of this browser' && !p.clockWarn,
     'ntp line: a stick 2 s ahead says so, without a warning');
  ok(p.ntp === 'Last NTP sync 07:41 UTC, corrected 0.004 s' && !p.ntpWarn,
     'ntp line: a synced stick shows the sync time and the correction');

  p = ntpLine({ now: at('07:52:11'), ntp: synced }, seen, 'pool.ntp.org');
  ok(p.clock.endsWith('matches this browser'), 'ntp line: under 2 s matches this browser');

  p = ntpLine({ now: at('07:50:00'), ntp: synced }, seen, 'pool.ntp.org');
  ok(p.clock.includes('2 min behind this browser') && p.clockWarn && p.clock.endsWith('one of the two clocks is wrong'),
     'ntp line: more than a minute off is a warning that says one of the clocks is wrong');

  p = ntpLine({ now: 3, ntp: null }, seen, 'pool.ntp.org');
  ok(p.clockWarn && p.clock.includes('1970-01-01') && p.clock.includes('57 years behind'),
     'ntp line: a stick that never set its clock shows 1970 and a warning');

  p = ntpLine({ now: at('07:52:10'), ntp: null }, seen, 'pool.ntp.org');
  ok(p.ntp.startsWith('No sync yet') && p.ntpWarn, 'ntp line: a server set and no status file is "No sync yet"');
  p = ntpLine({ now: at('07:52:10'), ntp: null }, seen, '');
  ok(p.ntp === 'NTP is off' && !p.ntpWarn, 'ntp line: no server is "NTP is off"');
  p = ntpLine({ now: at('07:52:10'), ntp: { event: 'unsync', time: String(at('07:50:00')), offset: '', stratum: '16', last_sync: String(at('07:41:00')) } },
    seen, 'pool.ntp.org');
  ok(p.ntp === 'Lost sync (last sync 07:41 UTC)' && p.ntpWarn, 'ntp line: unsync names the last sync');
  p = ntpLine({ now: at('07:52:10'), ntp: { event: 'unsync', time: '1', offset: '', stratum: '16', last_sync: '' } }, seen, 'x');
  ok(p.ntp === 'Lost sync (never synced)', 'ntp line: unsync with no earlier sync says never synced');
  p = ntpLine({ now: at('07:52:10'), ntp: { event: 'periodic', time: String(at('07:52:00')), offset: '-0.0125', stratum: '2', last_sync: String(at('07:52:00')) } },
    seen, 'x');
  ok(p.ntp === 'Last NTP sync 07:52 UTC, corrected 0.0125 s', 'ntp line: a negative offset is shown as a size');
  p = ntpLine({ now: at('07:52:10'), ntp: { event: 'stratum', time: String(at('07:52:00')), offset: '', stratum: '3', last_sync: '' } }, seen, 'x');
  ok(p.ntp === 'Last NTP sync 07:52 UTC', 'ntp line: an empty offset is left out, the event time stands in for the sync');
  p = ntpLine({ now: at('07:52:10'), ntp: { ...synced, last_sync: String(at('07:52:10') - 86400 * 2) } }, seen, 'x');
  ok(/^Last NTP sync 2026-10-16 07:52 UTC/.test(p.ntp), 'ntp line: a sync on another day carries its date');
  p = ntpLine({ now: at('07:52:10'), ntp: { ...synced, offset: '1792321465.657234' } }, seen, 'x');
  ok(p.ntp === 'Last NTP sync 07:41 UTC, set the clock (it was 57 years off)', 'ntp line: the boot step from 1970 reads as setting the clock');
  p = ntpLine(null, seen, 'x');
  ok(p.clock === '' && p.ntp.startsWith('No sync yet'), 'ntp line: no answer at all does not throw');

  /* The zone the stick applied (confd sends it as "tz"). */
  const tzs = (tz) => JSON.stringify(parseTz(tz));
  ok(tzs('BRT3') === '{"name":"BRT","east":-10800,"dst":false}', 'tz: BRT3 is UTC-3');
  ok(tzs('ICT-7') === '{"name":"ICT","east":25200,"dst":false}', 'tz: ICT-7 is UTC+7 (the POSIX sign is inverted)');
  ok(tzs('IST-5:30') === '{"name":"IST","east":19800,"dst":false}', 'tz: IST-5:30 is UTC+5:30');
  ok(tzs('CET-1CEST,M3.5.0,M10.5.0/3') === '{"name":"CET","east":3600,"dst":true}', 'tz: CET-1CEST,rules is the standard offset, flagged as having DST');
  ok(tzs('<+0330>-3:30') === '{"name":"+0330","east":12600,"dst":false}', 'tz: a quoted name is read');
  ok(tzs('EST5EDT') === '{"name":"EST","east":-18000,"dst":true}', 'tz: a DST name with no rules still means DST');
  ok(tzs('UTC0') === '{"name":"UTC","east":0,"dst":false}', 'tz: UTC0 is offset 0, not null');
  ok(parseTz('') === null && parseTz(undefined) === null && parseTz('garbage') === null && parseTz('AB3') === null
     && parseTz('ICT-99') === null && parseTz('ICT-7:75') === null && parseTz('<>3') === null && parseTz('ICT') === null,
     'tz: empty, garbage, a short name, an offset out of range, an empty quote or no offset all give null');

  const zsynced = { event: 'step', time: String(at('01:14:00')), offset: '0.001557', stratum: '2', last_sync: String(at('01:14:00')) };
  const seenz = Date.UTC(2026, 11, 20, 1, 14, 57);
  const atz = (hms) => Date.UTC(2026, 11, 20, ...hms.split(':').map(Number)) / 1000;
  p = ntpLine({ now: atz('01:14:57'), ntp: { ...zsynced, time: String(atz('01:14:00')), last_sync: String(atz('01:14:00')) }, tz: 'ICT-7' }, seenz, 'pool.ntp.org');
  ok(p.clock === 'Stick clock 2026-12-20 08:14:57 ICT (UTC+7), 01:14:57 UTC, matches this browser', 'ntp line: local time, the zone, UTC beside it: ' + p.clock);
  ok(p.ntp === 'Last NTP sync 08:14 ICT, corrected 0.001557 s', 'ntp line: the sync time is in the same zone: ' + p.ntp);
  p = ntpLine({ now: atz('01:14:57'), ntp: null, tz: '' }, seenz, 'x');
  ok(p.clock === 'Stick clock 2026-12-20 01:14:57 UTC, matches this browser', 'ntp line: an empty tz keeps the UTC text');
  p = ntpLine({ now: atz('01:14:57'), ntp: null }, seenz, 'x');
  ok(p.clock === 'Stick clock 2026-12-20 01:14:57 UTC, matches this browser', 'ntp line: no tz member (an older confd) keeps the UTC text');
  p = ntpLine({ now: atz('01:14:57'), ntp: null, tz: 'garbage' }, seenz, 'x');
  ok(p.clock === 'Stick clock 2026-12-20 01:14:57 UTC, matches this browser', 'ntp line: an unreadable tz falls back to the UTC text');
  p = ntpLine({ now: atz('23:30:00'), ntp: null, tz: 'ICT-7' }, atz('23:30:00') * 1000, 'x');
  ok(p.clock.startsWith('Stick clock 2026-12-21 06:30:00 ICT (UTC+7), 23:30:00 UTC'), 'ntp line: the local date moves on past midnight UTC');
  p = ntpLine({ now: atz('01:14:57'), ntp: null, tz: 'BRT3' }, seenz, 'x');
  ok(p.clock === 'Stick clock 2026-12-19 22:14:57 BRT (UTC-3), 01:14:57 UTC, matches this browser', 'ntp line: a zone behind UTC goes to the day before');
  p = ntpLine({ now: atz('01:14:57'), ntp: null, tz: 'CET-1CEST,M3.5.0,M10.5.0/3' }, seenz, 'x');
  ok(p.clock === 'Stick clock 2026-12-20 02:14:57 CET (UTC+1, daylight saving not shown), 01:14:57 UTC, matches this browser', 'ntp line: DST rules are named as not shown: ' + p.clock);
  p = ntpLine({ now: atz('01:14:57') + 300, ntp: null, tz: 'IST-5:30' }, seenz, 'x');
  ok(p.clockWarn && p.clock.includes('IST (UTC+5:30)') && p.clock.includes('5 min ahead of this browser'), 'ntp line: the gap to the browser is the same in any zone');
  p = ntpLine({ now: atz('01:14:57'), ntp: { event: 'unsync', time: '1', offset: '', stratum: '16', last_sync: String(atz('00:50:00') - 86400) }, tz: 'BRT3' }, seenz, 'x');
  ok(p.ntp === 'Lost sync (last sync 2026-12-18 21:50 BRT)', 'ntp line: a sync on another local day carries its local date: ' + p.ntp);
  /* The tick: the line is redrawn from the last answer moved on by the elapsed
     time (config.js drawNtp), so a later "now" reads later and still matches. */
  p = ntpLine({ now: atz('01:14:57') + 5.4, ntp: null, tz: 'ICT-7' }, seenz + 5400, 'x');
  ok(p.clock === 'Stick clock 2026-12-20 08:15:02 ICT (UTC+7), 01:15:02 UTC, matches this browser', 'ntp line: a fractional now ticks on: ' + p.clock);
}

/* --- the kernel log ------------------------------------------------------- */
const { renderLogLines } = await import(join(root, 'web', 'tools.js'));

/* Real shape, from Anime4000/RTL960x#30: a <4> header followed by CONTINUATION
   lines carrying no prefix of their own. Those inherit the last level seen --
   otherwise the switch error under a warning renders as ordinary text. */
const KLOG = [
  '<4>',
  '<4>create ani vlan for mbcast fail, ret = 65672',
  '[WARNING] Return Error (0x10088:RT_ERR_RG_VLAN_USED_BY_SYSTEM) at line:18390',
  '<6>eth0: link up',
].join('\n');

const logbox = doc.createElement('div');
renderLogLines(KLOG, logbox);
ok(logbox.children.length === 3, 'blank lines are dropped, real ones kept');
ok(logbox.children[0].classList.contains('warn'), 'a <4> line is a warning');
ok(logbox.children[1].classList.contains('warn'),
   'a continuation line inherits the level above it');
ok(!logbox.children[2].classList.contains('warn'), 'and a later <6> resets it');
ok(!/^<\d>/.test(logbox.children[0].textContent), 'the priority prefix is not shown');

/* --- the switch MAC table ------------------------------------------------- */
/*
 * The link check (web/linkcheck.js): one finding per failed stage, each case
 * the issue names told apart, and the tracker that turns polls into facts.
 */
{
  const LC = await import(join(root, 'web', 'linkcheck.js'));
  const base = { state: 'O5', los: false, rx: -18.2, onuId: 1, alloc: 3, o7Held: false, stalled: true,
                 omci: { state: 'O5', mibSync: 184, resets: { olt: 1, local: 0, windowS: 600, recent: 0, loop: false } },
                 gem: 6, traffic: { in: 1000, out: 500 }, idle: 0, way: 'both' };
  const run = (over) => LC.linkCheck({ ...base, ...over });
  const at = (r, k) => r.stages.find((x) => x.key === k).status;

  let r = run({});
  ok(r.finding.stage === null && r.finding.cls === 'good' && r.stages.every((x) => x.status === 'ok'),
     'link check: a working line passes all five stages');
  r = run({ los: true, state: 'O1' });
  ok(r.finding.stage === 'light' && at(r, 'light') === 'fail' && at(r, 'registered') === 'wait',
     'link check: LOS fails the light stage and stops there');
  r = run({ state: 'O3', onuId: null, ranged: false });
  ok(r.finding.stage === 'registered' && /does not know this serial/.test(r.finding.text)
     && /no ONU-ID/.test(r.stages[1].evidence), 'link check: never ranged since the stall is an unknown serial');
  r = run({ state: 'O2', onuId: null, ranged: true });
  ok(/PLOAM password/.test(r.finding.text) && !/serial number \(GPON_SN\)/.test(r.finding.text),
     'link check: ranged and dropped again is the password');
  ok(/PLOAM password/.test(r.finding.text) && /vendor ID/.test(r.finding.text), 'link check: or the identity, when nothing tells how long O5 lasted');
  r = run({ state: 'O3', onuId: null, ranged: undefined });
  ok(/serial number or PLOAM password/.test(r.finding.text), 'link check: not tracked says both');
  {
    const pw = (over) => run({ state: 'O2', onuId: null, ...over }).stages[1].pw;
    ok(LC.pwOf('2 12').sent === 12 && LC.pwOf('2 12').asked === 2 && LC.pwOf(undefined) === null && LC.pwOf('2') === null,
       'password: the two counts, or nothing');
    ok(/sent it 4 times since it started\. That does not show that the OLT accepted it/.test(pw({ pw: LC.pwOf('5 12') }))
       && /sent it once/.test(pw({ pw: LC.pwOf('1 3') })), 'password: asked and sent, three messages to one answer');
    ok(pw({ pw: LC.pwOf('0 0') }) === 'The OLT has not asked for it since the stick started.', 'password: not asked');
    ok(pw({ pw: LC.pwOf('2 0') }) === '' && pw({ pw: null }) === '', 'password: nothing said when the counts do not settle it');
    ok(run({ pw: LC.pwOf('0 0') }).stages[1].pw === undefined && run({ state: 'O3', stalled: false, pw: LC.pwOf('0 0') }).stages[1].pw === undefined,
       'password: no row for a line that registers or is registered');
    const drops = (ms) => ({ n: 3, ms, loop: false, trying: false });
    for (const [what, over] of [['dropped at once', { drops: drops(100), ranged: true }], ['ranged and dropped', { ranged: true }],
      ['stuck before O5', { ranged: undefined }]]) {
      const t = run({ state: 'O2', onuId: null, pw: LC.pwOf('0 0'), ...over }).finding.text;
      ok(/serial number/.test(t) && /not asked/.test(t) && !/refuses the PLOAM password|serial number or PLOAM|Check the password/.test(t),
         `password: ${what} and never asked points at the serial number and identity: ${t}`);
      const u = run({ state: 'O2', onuId: null, pw: LC.pwOf('1 3'), ...over }).finding.text;
      ok(/PLOAM password/.test(u) && !/not asked/.test(u), `password: ${what} and asked keeps the password in the advice`);
    }
    const t = LC.trackLink(null, { facts: { state: 'O2' }, st: { onu_id: '-1', ploam_pw: '1 3' }, ports: {}, at: 0 }).f;
    ok(t.pw && t.pw.sent === 3, 'password: the member of /api/status reaches the check');
    const { renderLinkCheck } = await import(join(root, 'web', 'status.js'));
    renderLinkCheck(run({ state: 'O2', onuId: null, pw: LC.pwOf('0 0') }));
    ok(/PLOAM passwordThe OLT has not asked/.test(textOf(doc.querySelector('#lc-stages'))), 'password: the row is drawn under the checks');
  }
  r = run({ state: 'O4', onuId: 5 });
  ok(/ranging does not complete/.test(r.finding.text) && /ONU-ID 5/.test(r.stages[1].evidence),
     'link check: stuck in O4 is not called a credential fault');
  r = run({ state: 'O3', onuId: null, stalled: false });
  ok(r.finding.cls === 'warn' && at(r, 'registered') === 'wait', 'link check: not stalled yet is still registering');
  r = run({ state: 'O7', o7Held: true });
  ok(/disabled this ONU/.test(r.finding.text) && /kept/.test(r.stages[1].evidence), 'link check: O7 is the OLT disabling it');
  r = run({ omci: { ...base.omci, resets: { olt: 5, local: 0, windowS: 600, recent: 4, loop: true } } });
  ok(r.finding.stage === 'omci' && /MIB reset loop/.test(r.finding.text) && /4 MIB resets/.test(r.stages[2].evidence),
     'link check: a MIB reset loop fails the OMCI stage');
  r = run({ omci: { ...base.omci, resets: { olt: 5, local: 0, windowS: 600, recent: 1, loop: true } } });
  ok(r.finding.stage === null && at(r, 'omci') === 'wait' && /clears after a quiet window/.test(r.stages[2].evidence),
     'link check: a loop that has stopped is said, not failed');
  r = run({ omci: { ...base.omci, mibSync: 0 }, gem: 0 });
  ok(r.finding.stage === 'omci' && /has not provisioned anything/.test(r.finding.text), 'link check: registered and never provisioned');
  r = run({ omci: { ...base.omci, mibSync: 0 }, gem: 0, stalled: false });
  ok(r.finding.cls === 'warn' && at(r, 'omci') === 'wait', 'link check: early in O5 it waits for the provisioning');
  r = run({ gem: 0 });
  ok(r.finding.stage === 'services' && /no GEM port/.test(r.finding.text), 'link check: provisioned without a service');
  r = run({ omci: null, gem: undefined });
  ok(at(r, 'omci') === 'unknown' && at(r, 'services') === 'unknown' && r.finding.stage === null,
     'link check: a stock image reports unknown, not a fault');
  r = run({ traffic: { in: 0, out: 0 }, idle: 3, way: null });
  ok(r.finding.stage === 'traffic' && r.finding.cls === 'good' && /nothing goes out now$/.test(r.finding.head)
     && /normal while the router is off/.test(r.finding.text) && /VLAN setting/.test(r.finding.text),
     'link check: services and no traffic is not called a fault, and still says where to look');
  r = run({ traffic: { in: 0, out: 0 }, idle: 1 });
  ok(r.finding.cls === 'good' && at(r, 'traffic') === 'wait', 'link check: one quiet sample is not a fault');
  r = run({ traffic: null });
  ok(at(r, 'traffic') === 'wait' && /Measuring/.test(r.finding.text), 'link check: traffic needs two samples');
  ok(LC.linkCheck(null).finding.text === 'No answer from the stick yet.', 'link check: no answer');
  {
    const said = /could not apply the VLAN rules of your ISP/;
    const none = { in: 0, out: 0 };
    ok(said.test(run({ way: 'unanswered', refused: 1 }).finding.text), 'refused rules: said while the router gets no answer');
    ok(['both', 'measuring', 'in', 'quiet'].every((way) => !said.test(run({ way, refused: 1 }).finding.text)
       && !said.test(run({ way, refused: 1, traffic: none, idle: 9 }).finding.text)),
       'refused rules: nothing on a line that carries traffic or is idle, or before it is known');
    ok(!said.test(run({ way: 'unanswered', refused: 0 }).finding.text) && !said.test(run({ way: 'unanswered' }).finding.text),
       'refused rules: nothing without a refused table');
    ok(!LC.unanswered(null) && !LC.unanswered({ way: null }) && !LC.unanswered({ way: { way: 'both' } }) && !LC.unanswered({ way: { way: 'quiet' } })
       && LC.unanswered({ way: { way: 'unanswered' } }), 'refused rules: a line that passes traffic, or is idle, costs no extra read');
  }

  /* The headline of Status: never more than is known, and no full stop. */
  {
    const head = (over) => run(over).finding.head;
    const none = { omci: { ...base.omci, mibSync: 0 }, gem: 0 };
    const cases = [
      [{}, 'The line is up'], [{ way: null, traffic: null }, 'The line is up'], [{ way: 'quiet' }, 'The line is up'],
      [{ traffic: { in: 0, out: 0 }, idle: 1, way: null }, 'The line is up'], [{ traffic: { in: 0, out: 0 }, idle: 9 }, 'The line is up'],
      [{ way: 'in' }, 'The line is up, nothing goes out now'], [{ traffic: { in: 0, out: 0 }, idle: 1, way: 'in' }, 'The line is up, nothing goes out now'],
      [{ way: 'in', held: true }, 'The line is up, nothing goes out now'],
      [{ way: 'unanswered' }, 'The line is up, but your router gets almost no answers'],
      [{ dead: { why: 'priority', pri: 5 } }, 'The line is up, but nothing can go out'],
      [{ rx: -28 }, 'The line is up, but the light is weak'], [{ rx: -28, way: null, traffic: null }, 'The line is up, but the light is weak'],
      /* Not read: registered is all that is known. */
      [{ omci: null, gem: undefined, traffic: null, way: null }, 'Connected to your ISP'],
      [{ omci: null, gem: undefined }, 'The line is up'],
      [{ ...none, stalled: false }, 'Connected, the set-up is not done yet'], [{ gem: 0, stalled: false }, 'Connected, the set-up is not done yet'],
      [none, 'Connected, but your ISP set nothing up'], [{ gem: 0 }, 'Connected, but no service is set up'],
      [{ omci: { ...base.omci, mibSync: 0, resets: { ...base.omci.resets, recent: 9, loop: true } } }, 'Connected, but the set-up keeps starting over'],
      [{ noGrants: true }, 'Connected, but not allowed to send'],
      [{ state: 'O7', o7Held: true }, 'Your ISP switched the connection off'],
      [{ los: true, state: 'O1', rx: null }, 'No usable light on the fibre'], [{ los: true, state: 'O1', rx: -29 }, 'The light is too weak'],
      [{ state: 'O3', stalled: false }, 'Connecting to your ISP'], [{ state: 'O3', ranged: false }, 'Your ISP does not answer this stick'],
      [{ state: 'O4' }, 'The connection does not complete'],
      [{ state: 'O3', drops: { n: 5, ms: 9000, loop: true } }, 'Your ISP starts the connection, then drops it'],
      [{ safe: true, los: true, state: 'O1' }, 'Safe mode, the fibre is off'], [{ safe: true }, 'The line is up'],
      [{ trial: 'applying', state: 'O3' }, 'Trying the new login'], [{ trial: 'reverting', state: 'O3' }, 'Going back to the login before'],
      [{ trial: 'applying', los: true, state: 'O1', rx: null }, 'No usable light on the fibre'],
      [{ trial: 'watching' }, 'The line is up with the new login'], [{ trial: 'steady' }, 'The line is up'],
    ];
    for (const [over, want] of cases) ok(head(over) === want, 'headline: ' + want + ' (' + JSON.stringify(over).slice(0, 60) + '): ' + head(over));
    ok(LC.linkCheck(null).finding.head === 'No answer from the stick', 'headline: no answer yet');
    ok(cases.every(([over]) => { const f = run(over).finding; return !/[.…]$/.test(f.head) && !f.what.startsWith(f.head) && f.text; }),
       'headline: no full stop, not repeated under it, and the wizard has a text for each');
    ok(/^The line is up\. /.test(run({}).finding.text) && run({ safe: true, state: 'O1' }).stages.every((x) => x.status === 'unknown'),
       'headline: the wizard says it of a line that works, and safe mode passes no stage');
  }

  /* Light outside what the receiver is made for. */
  {
    const said = /light on the fibre is (too )?(weak|strong)/;
    const f = (over) => run(over).finding;
    ok([-27, -26.9, -23, -18.2, -8].every((rx) => !said.test(f({ rx }).text) && f({ rx }).cls === 'good' && !/weak|strong/.test(run({ rx }).stages[0].evidence)),
       'light: nothing from -27 to -8 dBm');
    ok(f({ rx: -27.1 }).cls === 'warn' && /is weak/.test(f({ rx: -27.1 }).text) && f({ rx: -27.1 }).seen === 'receive -27.1 dBm, weak'
       && f({ rx: -27.1 }).head === 'The line is up, but the light is weak' && /is strong/.test(f({ rx: -7.9 }).text) && /attenuator/.test(f({ rx: -7.9 }).todo),
       'light: outside it a working line gets a warning, with the figure');
    ok(f({ rx: -28, gem: 0 }).stage === 'services' && f({ rx: -28, way: 'unanswered' }).stage === 'traffic', 'light: on a line with another fault, that one is told');
    const no3 = { state: 'O3', onuId: null, ranged: false };
    ok(f({ ...no3, rx: -28 }).stage === 'light' && /too weak, which can keep/.test(f({ ...no3, rx: -28 }).text) && !/serial/.test(f({ ...no3, rx: -28 }).text)
       && /too strong, which can keep/.test(f({ ...no3, rx: -5 }).text), 'light: a line that does not register is told the light before the serial number');
    ok(/does not know this serial/.test(f({ ...no3, rx: -23 }).text) && /does not know this serial/.test(f({ ...no3, rx: null }).text)
       && /^Registering/.test(f({ ...no3, rx: -28, stalled: false }).text), 'light: not with good light, with none read, or while it is still registering');
    ok(/PLOAM password/.test(f({ state: 'O3', rx: -28, drops: { n: 5, ms: 150, loop: true } }).text), 'light: an OLT that cuts each O5 at once is still the password');
    ok(/too weak to use/.test(f({ los: true, state: 'O1', rx: -29 }).text) && /too strong to use/.test(f({ los: true, state: 'O1', rx: -6 }).text)
       && [null, -40, -18].every((rx) => /^No usable light/.test(f({ los: true, state: 'O1', rx }).head)), 'light: loss of signal says weak or strong only for a reading that shows it');
    ok([-27.04, -7.96].every((rx) => f({ rx }).cls === 'good' && !/weak|strong/.test(run({ rx }).stages[0].evidence)), 'light: judged by the figure shown, so -27.0 is not called weak');
    ok([-40, 8.164799].every((rx) => f({ rx }).cls === 'good') && f({ rx: -34 }).cls === 'warn' && f({ rx: 3 }).cls === 'warn'
       && /does not know this serial/.test(f({ ...no3, rx: 8.164799 }).text) && /too weak/.test(f({ ...no3, rx: -40 }).text), 'light: a reading that cannot be true says nothing about a line');
    ok(f({ rx: null }).cls === 'good' && f({ rx: undefined }).cls === 'good', 'light: no reading, nothing said');
  }

  /* What the OLT asked and did over OMCI. */
  {
    const st = (lines) => LC.omciState('onu state  : O5\nmib sync   : 0\n' + lines);
    ok(JSON.stringify(st('').asks) === '{"unknown":0,"refused":0}' && st('').resets === null, 'omci requests: an omcid without the lines reports none');
    const o = st('mib resets : olt 2  local 0  olt in last 600 s 0  loop no  (loops 0)\n'
      + 'unknowns   : me 3  msg 1  no instance 5  (/var/log/omcid-unknown.txt)\nrejected   : 9  not_supported 9\n'
      + '  rejected class=256 op=25 mt=25 result=not_supported count=1\n  rejected class=350 op=8 mt=8 result=not_supported count=8\n  4 more in /var/log/omcid-unknown.txt\n');
    ok(o.asks.unknown === 4 && o.asks.refused === 6, 'omci requests: kinds not known and kinds refused are counted, not the requests for a missing instance');
    const shown = /Kinds of request of the OLT: 4 not known and 6 refused/;
    const f = (over) => run({ gem: 0, omci: o, ...over }).finding;
    ok(shown.test(f({}).seen) && /working lines have some too/.test(f({}).seen) && shown.test(f({ omci: { ...o, mibSync: 9 } }).seen)
       && shown.test(f({ omci: { ...o, resets: { ...o.resets, loop: true, recent: 4 } } }).seen) && !shown.test(f({}).text),
       'omci requests: shown as evidence beside a fault of the OMCI setup');
    ok(run({ omci: { ...o, mibSync: 9 } }).finding.seen === '' && run({ omci: { ...o, mibSync: 9 } }).finding.cls === 'good'
       && !shown.test(run({ omci: { ...o, mibSync: 9 }, way: 'unanswered' }).finding.seen), 'omci requests: nothing on a working line, nor beside a traffic fault');
    ok(!/Kinds of request/.test(run({ gem: 0, omci: { ...o, asks: { unknown: 0, refused: 0 } } }).finding.seen) && !/Kinds of request/.test(run({ gem: 0 }).finding.seen),
       'omci requests: nothing without any, or not reported');
    const none = f({ omci: { ...o, resets: { ...o.resets, olt: 0 } } });
    ok(/has not begun to provision/.test(none.text) && /Ask your ISP/.test(none.todo) && !none.links.length, 'omci setup: an OLT that never reset the MIB has not begun');
    ok(/It began, and then set nothing up/.test(f({}).text) && f({}).links[0] === 'config/identity', 'omci setup: one that did began and stopped, and the identity is the suspect');
    ok([0, 2].every((olt) => { const x = f({ omci: { ...o, resets: { ...o.resets, olt, local: 1 } } }); return !/began|begun/.test(x.text) && x.links[0] === 'config/identity'; }),
       'omci setup: nor after a reset made on the stick, as the count is older than that');
    ok(!/began|begun/.test(f({ omci: { ...o, resets: null } }).text) && /ONU identity/.test(f({ omci: { ...o, resets: null } }).text), 'omci setup: without the count neither is claimed');
  }

  /* Nothing goes out: a port that is not there, a priority nobody carries. */
  {
    const { parseOmci: parseOmciT } = await import(join(root, 'web', 'omci.js'));
    const me = (cls, ...rows) => {
      const src = rows.map(([id, at]) => `${cls} Name ${id}\n` + Object.entries(at).map(([k, v]) => `    ${k}   ${v}\n`).join('')).join('')
        + `${rows.length} row${rows.length === 1 ? '' : 's'}\n`;
      return { ok: true, ...parseOmciT(src) };
    };
    const none = { rows: [], summary: { live: '0', pending: '0', dry_run: '0', rebuild_pending: '0', refused: '0' } };
    const svc = (...rows) => ({ ...none, rows: rows.map((x) => ({ state: 'live', kind: 'forward', dir: '1', inner_action: 'pass', outer_action: 'pass', ...x })) });
    const bp = (id, TPType, TPPointer) => [id, { TPType, TPPointer }];
    const mapper = (id, to) => [id, Object.fromEntries(to.map((v, p) => ['IwTpPtrPbit' + p, v]))];
    const iw = (id, IwOpt = '05') => [id, { IwOpt }];
    const X = 'ffff';
    const eth = me(11, [257, { AdminState: '00' }]);
    const base2 = { 47: me(47, bp(1, '01', '0101'), bp(2, '03', '1102')), 11: eth, 329: me(329),
      130: me(130, mapper(0x1102, ['8001', X, X, '8002', X, X, X, X])), 266: me(266, iw(0x8001), iw(0x8002)) };
    const D = (over, s = none, pri = null) => LC.deadEnd(s, { ...base2, ...over }, pri);

    ok(D({}) === null && D({}, svc({})) === null, 'wrong port: nothing when the port exists, also without a VEIP');
    const veip = me(47, bp(1, '0b', '0601'), bp(2, '03', '1102'));
    let d = D({ 47: veip });
    ok(d && d.why === 'port' && d.veip === true && d.to[0] === 0x601 && d.have[0] === 0x101, 'wrong port: the OLT uses a VEIP and the stick has none');
    d = D({ 47: veip, 329: me(329, [0x0e01, { AdminState: '00' }]) });
    ok(d && d.why === 'port' && d.veip === false, 'wrong port: a VEIP under another number is not one that is turned off');
    ok(D({ 47: me(47, bp(1, '01', '0101'), bp(2, '01', '0102'), bp(3, '01', '0103')) }) === null, 'wrong port: ports that do not exist beside one that does are normal');
    ok(D({ 47: veip }, svc({})) === null && D({ 47: veip }, svc({ dir: '3' })) === null && D({ 47: veip }, svc({ dir: '2' })) !== null, 'wrong port: not with a live upstream rule');
    ok([{ rebuild_pending: '1' }, { pending: '2' }, { dry_run: '1' }].every((x) => D({ 47: veip }, { ...none, summary: { ...none.summary, ...x } }) === null)
       && D({ 47: veip }, null) === null, 'wrong port: not while the rules are being built, switched off or not read');
    ok([{ 47: { ...veip, ok: false } }, { 47: veip, 11: undefined }, { 47: veip, 329: { ...me(329), rows: 1 } }, { 47: veip, 11: { ...eth, truncated: true } },
        { 47: veip, 329: { ok: true, ...parseOmciT('') } }, { 47: me(47, bp(2, '03', '1102')) }].every((x) => D(x) === null),
       'wrong port: not when a table was not read whole, or no port of the router is set up');

    ok(JSON.stringify(D({}, none, 5)) === '{"why":"priority","pri":5}', 'priority: the tag has one that no GEM port carries');
    ok(D({}, none, 3) === null && D({}, none, 0) === null, 'priority: not one that is carried');
    ok(D({}, none, null) === null, 'priority: not when the stick adds no tag');
    ok(D({}, svc({ inner_action: 'push' }), 5) === null && D({}, svc({}), 5) !== null, 'priority: not when the rule that adds the tag is in');
    ok(D({ 130: me(130, mapper(0x1102, ['8001', X, X, X, X, X, X, X])) }, none, 5) === null
       && D({ 130: me(130, mapper(0x1102, ['8001', '7777', X, X, X, X, X, X])) }, none, 5) === null, 'priority: a mapper with one GEM port carries them all');
    ok(D({ 47: me(47, bp(1, '01', '0101'), bp(2, '03', '1102'), bp(3, '05', '8001')) }, none, 5) === null
       && D({ 47: me(47, bp(1, '01', '0101'), bp(2, '03', '1102'), bp(3, '05', '07fe'), bp(4, '06', '0001')), 266: me(266, iw(0x8001), iw(0x8002), iw(0x7fe, '06')) }, none, 5) !== null,
       'priority: a GEM port without a mapper carries them all, the broadcast and multicast ones carry none');
    ok([{ 130: undefined }, { 266: { ...base2[266], ok: false } }, { 130: me(130) }, { 47: me(47, bp(1, '01', '0101')) }, { 47: me(47, bp(1, '01', '0101'), bp(2, '04', '1102')) }]
      .every((x) => D(x, none, 5) === null), 'priority: not when a table is missing or a port is of a kind the page does not know');

    const f = (dead, over) => run({ way: 'in', held: true, dead, ...over }).finding;
    const p = f({ why: 'port', veip: true, to: [0x601], have: [0x101] });
    ok(p.cls === 'bad' && /port this stick does not have/.test(p.what) && /0x0601.*0x0101/.test(p.seen) && /"Create a VEIP"/.test(p.todo) && p.links[0] === 'config/identity',
       'wrong port: said with both ports and the setting');
    ok(!/VEIP/.test(f({ why: 'port', veip: false, to: [0x601], have: [0x101, 0xe01] }).todo), 'wrong port: no advice to turn on what is on');
    const q = f({ why: 'priority', pri: 5 });
    ok(q.cls === 'bad' && /priority 5/.test(q.what) && q.links[0] === 'config/vlan', 'priority: said with the setting');
    ok(!/does not have|carries that/.test(f(null).text) && !/does not have|carries that/.test(run({}).finding.text), 'nothing goes out: without either cause the old advice stays');

    let T = null, x = null;
    const dead = { why: 'port', veip: true, to: [0x601], have: [0x101] };
    for (let i = 0; i < 20; i++) {
      x = LC.trackLink(T, { facts: { state: 'O5', los: false, rx: -20 }, st: { onu_id: '1' }, at: i * 15000, gem: 6, dead,
        ports: { 0: { ifInBroadcastPkts: String(3 * i) }, 2: { ifInOctets: String(100 * i), ifOutOctets: i < 19 ? '700' : '900' } } });
      T = x.T;
      if (i === 5) ok(x.f.dead === null, 'nothing goes out: not before three minutes of it');
      if (i === 18) ok(x.f.dead === dead, 'nothing goes out: then it is passed on');
    }
    ok(x.f.dead === null, 'nothing goes out: and a frame that leaves ends it at once');
  }

  /* Each finding on its own: what it means, what was seen, one thing to do and
     the page for it. */
  {
    const html = readFileSync(join(root, 'web', 'index.html'), 'utf8');
    const st = await import(join(root, 'web', 'status.js'));
    const faults = [
      [{ los: true, state: 'O1' }],
      [{ state: 'O7' }], [{ state: 'O7', o7Held: true }, 'config/line/GPON_KEEP_DISABLE'],
      [{ noGrants: true }],
      [{ state: 'O3', drops: { n: 3, ms: 100, loop: true } }, 'config/line', 'config/identity'],
      [{ state: 'O3', drops: { n: 3, ms: 12000, loop: true } }, 'config/identity'],
      [{ state: 'O4', onuId: 5 }, 'system/logs'],
      [{ state: 'O3', onuId: null, ranged: true }, 'config/line', 'config/identity'],
      [{ state: 'O3', onuId: null, ranged: false }, 'config/line'],
      [{ state: 'O3', onuId: null }, 'config/line'],
      [{ omci: { mibSync: 4, resets: { olt: 3, recent: 3, windowS: 300, loop: true } } }, 'config/identity'],
      [{ omci: { mibSync: 0, resets: null }, gem: 0 }, 'config/identity'],
      [{ gem: 0 }],
      [{ way: 'unanswered', refused: 1 }, 'config/vlan', 'system/logs'],
      [{ way: 'unanswered' }, 'config/vlan'],
    ];
    ok(faults.every(([over, ...links]) => {
      const { finding: x, stages } = run(over);
      return x.what && x.todo && x.text === x.what + ' ' + x.todo && JSON.stringify(x.links) === JSON.stringify(links)
        && x.seen && x.seen === stages.find((s) => s.key === x.stage).evidence;
    }), 'findings: every fault has a meaning, the evidence of its stage, one thing to do, and its own pages');
    ok(Object.keys(st.PAGES).every((k) => {
      const [tab, sub] = k.split('/');
      const name = new RegExp(`data-tab="${tab}">([^<]*)<`).exec(html)[1] + ', ' + new RegExp(`id="st-${tab}-${sub}"[^>]*>([^<]*)<`).exec(html)[1];
      return st.PAGES[k] === name.replace('&amp;', '&');
    }), 'findings: the linked pages exist, under the names the tabs show');
    ok(run({}).finding.seen === '' && run({}).finding.todo === '' && !run({}).finding.links.length
       && run({ traffic: { in: 0, out: 0 }, idle: 3 }).finding.seen === ''
       && run({ state: 'O3', stalled: false }).finding.seen === '', 'findings: a line without a fault, or still registering, shows no evidence line');
    ok(/syslog\.txt/.test(run(faults[10][0]).finding.todo) && /omcid\.log/.test(run(faults[13][0]).finding.todo)
       && ![10, 13].some((i) => /\b[Tt]he log\b/.test(run(faults[i][0]).finding.todo)),
       'findings: a reset loop and a refused VLAN rule point at the file of the bundle that has the lines, not at the kernel log');

    const box = doc.querySelector('#lc-finding');
    st.renderLinkCheck(run({ state: 'O3', onuId: null, ranged: true }));
    const links = () => box.children.flatMap((c) => c.children).filter((c) => c.tagName === 'a');
    ok(box.className === 'state-note bad' && box.children.length === 3 && /^Seen: O3, no ONU-ID\.$/.test(textOf(box.children[1]))
       && links().map((a) => a.href + ' ' + textOf(a)).join('|') === '#config/line Open Config, Line|#config/identity Open Config, ONU identity',
       'findings: the page shows meaning, evidence and action, with the links');
    const first = links()[0];
    st.renderLinkCheck(run({ state: 'O2', onuId: null, ranged: true }));
    ok(links()[0] === first && /Seen: O2/.test(textOf(box)), 'findings: the next poll updates the evidence and keeps the link, so it keeps the focus');
    st.renderLinkCheck(run({ way: 'unanswered' }));
    ok(links().length === 1 && links()[0].href === '#config/vlan', 'findings: another finding has its own link, not the one before');
    st.renderLinkCheck(run({}));
    ok(!links().length && box.children.length === 1, 'findings: and a working line has none');
  }

  /* The switch that reports the stored identity: said only next to an advice
     to check the identity, and only when the page knows that it is off. */
  {
    const off = /reports the image defaults now/;
    const bad = [
      { gem: 0, stalled: true, omci: { mibSync: 0, resets: null } },
      { omci: { mibSync: 4, resets: { olt: 3, recent: 3, windowS: 300, loop: true } } },
      ...[100, 1500, 12000].map((ms) => ({ state: 'O3', stalled: true, ranged: true, drops: { n: 3, ms, loop: true } })),
      { state: 'O3', stalled: true, ranged: true },
    ];
    ok(bad.every((b) => off.test(run({ ...b, identity: false }).finding.text)
                        && /ONU identity/.test(run({ ...b, identity: false }).finding.text)),
       'identity switch: off is said in every finding that names the identity, with where to turn it on');
    ok(bad.every((b) => !off.test(run({ ...b, identity: true }).finding.text) && !off.test(run(b).finding.text)),
       'identity switch: nothing when it is on, or not known');
    ok(!off.test(run({ identity: false }).finding.text) && !off.test(run({ state: 'O3', stalled: true, ranged: false, identity: false }).finding.text),
       'identity switch: nothing on a working line, or when the serial number is the suspect');
    const st = await import(join(root, 'web', 'state.js'));
    const keep = [st.S.FW, st.S.SETTINGS];
    st.S.SETTINGS = { GPON_SN: {} };
    st.S.FW = {};
    const unknown = st.identityReported();
    st.S.FW = { switches: {} };
    const isOff = st.identityReported();
    st.S.FW = { switches: { 'omci-identity.on': true } };
    ok(unknown === undefined && isOff === false && st.identityReported() === true, 'identity switch: not known until /api/firmware answered');
    [st.S.FW, st.S.SETTINGS] = keep;
    ok(/trackLink\(LINK\.T, \{[^}]*identity: identityReported\(\)/.test(readFileSync(join(root, 'web', 'app.js'), 'utf8')),
       'identity switch: the status poll passes it on');
  }

  /* Which way the frames go, over polls of 15 s: each row is what one poll
     adds to unicast in, multicast in, broadcast in, unicast out, multicast
     out and broadcast out. */
  {
    const K = ['ifInUcastPkts', 'ifInMulticastPkts', 'ifInBroadcastPkts', 'ifOutUcastPkts', 'ifOutMulticastPkts', 'ifOutBroadcastPkts', 'dot1dTpPortInDiscards'];
    const O5 = { state: 'O5', los: false, rx: -18 };
    const walk = (polls, add, T = null, from = 0) => {
      const c = T ? T.c : [0, 0, 0, 0, 0, 0, 0];
      let t = { T: T && T.T };
      for (let i = 0; i < polls; i++) {
        const a = typeof add === 'function' ? add(i) : add;
        a.forEach((v, k) => { c[k] += v; });
        const row = Object.fromEntries(K.map((k, j) => [k, String(c[j])]));
        row.ifInOctets = String(64 * (c[0] + c[1] + c[2]));
        row.ifOutOctets = String(64 * (c[3] + c[4] + c[5]));
        t = LC.trackLink(t.T, { facts: O5, st: { onu_id: '1' }, ports: { 2: row }, at: (from + i) * 15000, gem: 6 });
      }
      const f = LC.linkCheck(t.f).finding;
      return { T: { T: t.T, c }, way: t.f.way, text: f.text, cls: f.cls };
    };
    const PADI = [0, 0, 0, 0, 0, 5];
    let w = walk(20, PADI);
    ok(w.way === 'unanswered' && w.cls === 'warn' && /next to nothing has come back to it/.test(w.text) && /VLAN setting/.test(w.text),
       'traffic: a router that asks for minutes and gets no answer is told about the VLAN');
    w = walk(8, PADI);
    ok(w.cls === 'good' && /Measuring/.test(w.text), 'traffic: not in the first two minutes');
    w = walk(20, [0, 40, 3, 0, 0, 5]);
    ok(w.way === 'unanswered', 'traffic: multicast and broadcast from the fibre are no answer');
    /* The shape of a reported line whose upstream never worked: about two
       broadcasts a second out, a unicast frame a minute in, none out. */
    w = walk(60, (i) => [i % 4 ? 0 : 1, 0, 0, 0, 0, 32]);
    ok(w.way === 'unanswered' && w.cls === 'warn', 'traffic: a stray unicast frame a minute is no answer to a router that only asks');
    /* The port counts a unicast frame it throws away both as received and as
       discarded (measured on a downstream rule that did not match). */
    w = walk(20, [2, 0, 0, 2, 0, 3, 2]);
    ok(w.way === 'unanswered' && w.cls === 'warn', 'traffic: unicast frames the switch threw away are no answer');
    w = walk(20, [5, 40, 3, 5, 0, 0, 43]);
    ok(w.way === 'both', 'traffic: discarded multicast and broadcast take nothing off the answers');
    w = walk(20, [5, 0, 40, 5, 0, 0, 40]);
    ok(w.way === 'both', 'traffic: discarded broadcast alone takes nothing off the answers');
    w = walk(240, [3, 0, 13, 0, 0, 1]);
    ok(w.way === 'quiet' && !/both ways/.test(w.text), 'traffic: frames the OLT sends by itself are not "carrying traffic"');
    w = walk(240, [2, 0, 0, 0, 0, 2]);
    ok(w.cls === 'good', 'traffic: a router that only checks its gateway, and is answered, is not a fault');
    w = walk(20, PADI);
    w = walk(1, [1, 0, 0, 1, 0, 0], w.T, 20);
    ok(w.way === 'both' && /passes both ways/.test(w.text), 'traffic: one frame addressed to the router ends it');
    w = walk(240, [0, 40, 3, 0, 0, 0]);
    ok(w.way === 'in' && w.cls === 'good' && /normal while the router is off/.test(w.text),
       'traffic: only multicast and broadcast coming in is not a fault, and not "carrying traffic"');
    w = walk(20, PADI);
    w = walk(28, [0, 40, 3, 0, 0, 0], w.T, 20);
    ok(w.way === 'in' && w.cls === 'good', 'traffic: a router switched off after that is not blamed any more');
    w = walk(240, (i) => [0, 0, 0, 0, 2, i % 4 ? 0 : 1]);
    ok(w.way === 'quiet' && w.cls === 'good', 'traffic: an idle router that announces itself for an hour is not a fault');
    w = walk(240, (i) => (i % 8 ? [0, 20, 2, 0, 0, 0] : [1, 20, 2, 1, 0, 0]));
    ok(w.way === 'both', 'traffic: a line with only a keepalive every two minutes is a working one');
    /* The same stray frame against a router that asks slowly: few frames a
       poll, many since the last answer. */
    w = walk(240, (i) => [i % 4 ? 0 : 1, 0, 0, 0, 0, 5]);
    ok(w.way === 'unanswered' && w.cls === 'warn', 'traffic: a stray unicast frame a minute is no answer to a router that asks slowly either');
    w = walk(20, [1, 0, 0, 0, 0, 1], w.T, 240);
    ok(w.way !== 'unanswered', 'traffic: and answers to its requests end it');
    w = walk(60, (i) => [i % 4 ? 0 : 3, 0, 0, 0, 0, 5]);
    ok(w.way === 'unanswered', 'traffic: nor are three a minute for twenty requests');
    w = walk(40, (i) => [0, 0, 0, 0, 0, i % 4 ? 0 : 3]);
    ok(w.way === 'unanswered', 'traffic: a router that asks three times a minute is told too');
    /* A poll whose answer has no counters does not start the time over. */
    w = walk(20, PADI);
    let miss = LC.trackLink(w.T.T, { facts: O5, st: { onu_id: '1' }, ports: {}, at: 20 * 15000, gem: 6 });
    ok(LC.linkCheck(miss.f).finding.cls === 'warn', 'traffic: a poll without counters keeps the warning');
    ok(walk(1, PADI, { T: miss.T, c: w.T.c }, 21).way === 'unanswered', 'traffic: and so does the one after it');
    w = walk(240, (i) => [i % 4 === 1 ? 1 : 0, 0, 0, i % 4 ? 0 : 1, 0, 30]);
    ok(w.way === 'both', 'traffic: an answer that falls in the poll after its request is one');
    /* A DHCP client that asks in a burst and then waits five minutes. */
    let warned = 0;
    for (let i = 0, x = { T: null }; i < 120; i++) {
      x = walk(1, i % 24 < 5 ? [0, 0, 0, 0, 0, 1] : [0, 0, 0, 0, 0, 0], x.T, i);
      if (x.way === 'unanswered') warned++;
    }
    ok(warned > 60, 'traffic: bursts with minutes between them are told from the second one on, and between them');
    /* Wrong VLAN for the internet while TV multicast passes: nothing at the
       fibre port tells the discarded unicast from the rest, what leaves the
       host port does. The stick answers its own web page beside it. */
    const tv = (gone, own = 40, skew = () => 0, polls = 40) => {
      let T = null, f = null;
      for (let i = 0; i < polls; i++) {
        const mine = 9000 + own * i;
        f = LC.trackLink(T, { facts: O5, st: { onu_id: '1' }, at: i * 15000, gem: 6, ports: {
          0: { ifOutUcastPkts: String(mine + (gone ? 0 : 30 * i)) },
          2: { ifInOctets: String(9e4 * i), ifOutOctets: String(2e3 * i), ifInUcastPkts: String(30 * i), ifInMulticastPkts: String(750 * i),
               dot1dTpPortInDiscards: String(gone ? 30 * i : 0), ifOutUcastPkts: String(30 * i), ifOutBroadcastPkts: String(5 * i) },
          3: { ifInUcastPkts: String(mine + skew(i)) } } });
        T = f.T;
      }
      return f.f.way;
    };
    ok(tv(true) === 'unanswered', 'traffic: unicast thrown away while multicast passes is no answer');
    /* The reads of two ports with the stick answering in between: the dips
       measured under heavy management load, 60 polls in a row. */
    const DIPS = [2, 0, 0, 0, 0, 0, 0, 0, 6, 0, 0, 0, 0, 15, 5, 0, 0, 0, 0, 11, 0, 16, 4, 3, 4, 0, 5, 0, 1, 0,
      0, 0, 0, 0, 0, 0, 6, 0, 8, 1, 0, 0, 6, 0, 0, 0, 0, 0, 0, 0, 0, 2, 0, 0, 7, 0, 4, 0, 5, 4];
    ok([20, 30, 40, 50, 60].every((n) => tv(true, 40, (i) => DIPS[i], n) === 'unanswered'), 'traffic: nor with frames of the stick between the reads of two ports');
    ok(tv(false) === 'both' && tv(false, 40, (i) => DIPS[i], 60) === 'both', 'traffic: and unicast that reaches the router is');
    /* An idle line that works: one unicast frame out and one back every two
       minutes, broadcasts of the router beside. A dip hides the frame from
       the host port count of its poll, and the next poll has it there and
       not at the fibre port: what was not discarded counts all the same. */
    const idleLine = (off) => {
      let T = null, said = false, u = 0;
      for (let i = 0; i < 60; i++) {
        if ((i + off) % 8 === 0) u++;
        const mine = 9000 + 40 * i;
        const f = LC.trackLink(T, { facts: O5, st: { onu_id: '1' }, at: i * 15000, gem: 6, omci: { state: 'O5', mibSync: 9, resets: null }, ports: {
          0: { ifOutUcastPkts: String(mine + u) }, 3: { ifInUcastPkts: String(mine + DIPS[i]) },
          2: { ifInOctets: String(100 * u), ifOutOctets: String(100 * u + 64 * i), ifInUcastPkts: String(u), ifOutUcastPkts: String(u),
               ifOutBroadcastPkts: String(i) } } });
        T = f.T;
        said = said || f.f.way === 'unanswered';
      }
      return said;
    };
    ok([0, 1, 2, 3, 4, 5, 6, 7].every((off) => !idleLine(off)), 'traffic: an idle working line is not blamed for those frames');
    /* Port counters by the poll, with the ones of the host and the CPU port. */
    const line = (polls, at) => {
      let T = null;
      const c = { own: 9000, u: 0, disc: 0, mc: 0, ou: 0, ob: 0 }, ways = [];
      for (let i = 0; i < polls; i++) {
        const a = at(i);
        for (const k of Object.keys(c)) c[k] += a[k] || 0;
        const f = LC.trackLink(T, { facts: O5, st: { onu_id: '1' }, at: i * 15000, gem: 6, omci: { state: 'O5', mibSync: 9, resets: null }, ports: {
          0: { ifOutUcastPkts: String((c.own + c.u - c.disc) % (a.wrap || 1e12)) }, 3: { ifInUcastPkts: String(c.own + (a.dip || 0)) },
          2: { ifInOctets: String(100 * (c.u + c.mc)), ifOutOctets: String(100 * (c.ou + c.ob)), ifInUcastPkts: String(c.u), ifInMulticastPkts: String(c.mc),
               dot1dTpPortInDiscards: String(c.disc + (a.tv || 0) * i - (a.behind || 0)), ifOutUcastPkts: String(c.ou % (a.wrapOut || 1e12)), ifOutBroadcastPkts: String(c.ob) } } });
        T = f.T;
        ways.push(f.f.way);
      }
      return ways;
    };
    /* A router that worked, was silent for a while and asks again. */
    const back = (gap, late = 0) => line(120, (i) => (i < 40 ? { own: 9, u: 2, ou: 2, ob: 1 } : i < 40 + late ? { own: 9, ob: 2 }
      : i < 40 + late + gap ? { own: 9 } : { own: 9, ob: 3 }));
    ok([5, 8, 11, 13].every((gap) => [0, 1, 3].every((late) => !back(gap, late).slice(0, 40 + late + gap + 11).includes('unanswered')
      && back(gap, late)[40 + late + gap + 14] === 'unanswered')), 'traffic: a router that restarts gets three minutes for its first answer');
    const hourOff = line(320, (i) => (i < 40 ? { own: 9, u: 2, ou: 2, ob: 1 } : i < 53 ? { own: 9 } : i < 55 ? { own: 9, ob: 3 } : i < 295 ? { own: 9 } : { own: 9, ob: 3 }));
    ok(!hourOff.slice(0, 295 + 11).includes('unanswered') && hourOff[295 + 14] === 'unanswered', 'traffic: and so does one that sent some frames an hour ago');
    /* One keepalive every two minutes, other frames of the provider thrown away, one dip at the poll of an answer. */
    ok([1, 2, 3].every((dips) => !line(120, (i) => ({ own: 40, tv: 9, mc: 9, ob: 1, u: i % 8 === 0 ? 1 : 0, ou: i % 8 === 0 ? 1 : 0,
      dip: i >= 48 && i < 48 + dips ? 6 : 0 })).includes('unanswered')), 'traffic: an answer that the host port shows some polls late is one');
    ok(line(120, (i) => ({ own: 40, tv: 9, mc: 9, ob: 2, dip: i % 8 ? 0 : 6 }))[119] === 'unanswered', 'traffic: and a dip alone is none');
    /* The answers stop, and the router asks for a minute every six: one burst more than before, not never. */
    ok([4, 6].every((n) => line(120, (i) => (i < 40 ? { own: 9, u: 2, ou: 2, ob: 1 } : { own: 9, ob: (i - 40) % 24 < n ? 1 : 0 }))
      .slice(0, 40 + 2 * 24 + n + 1).includes('unanswered')), 'traffic: a line that breaks is told by the third burst of the router');
    /* A stray frame thrown away every 30 s, the router sends unicast, and the stick talks between the reads. */
    const strays = line(60, (i) => ({ own: 40, u: i % 2, disc: i % 2, mc: 700, ou: 20, ob: 3, dip: DIPS[i] }));
    ok(strays.slice(14).filter((x) => x === 'unanswered').length >= 40, 'traffic: rare stray frames and those dips together are no answers');
    const wrong = { own: 40, u: 5, disc: 5, mc: 700, ou: 2, ob: 3 };
    const steady = (w) => w[39] === 'unanswered' && w.slice(39).every((x) => x === 'unanswered');
    ok(steady(line(80, (i) => ({ ...wrong, wrap: i < 50 ? 1e12 : 5000 }))), 'traffic: a host port count that starts over keeps the warning');
    ok(steady(line(80, (i) => ({ ...wrong, wrapOut: i < 50 ? 1e12 : 90 }))), 'traffic: and so does another frame count that wraps');
    ok(steady(line(80, (i) => ({ ...wrong, behind: i === 50 ? 1 : 0 }))) && steady(line(80, (i) => ({ ...wrong, behind: i % 5 ? 0 : 2 }))),
       'traffic: a frame between the reads of the unicast and of the discards is no answer');
    /* Nothing out on the fibre, with and without broadcasts from the router side:
       rate is how many a poll, a number or by the poll; sent, the polls at
       which a frame goes out on the fibre. */
    const held = (rate, inn, polls = 20, sent = []) => {
      let T = null, f = null, asks = 0, bytes = 700;
      for (let i = 0; i < polls; i++) {
        asks += typeof rate === 'function' ? rate(i) : rate;
        if (sent.includes(i)) bytes += 64;
        f = LC.trackLink(T, { facts: O5, st: { onu_id: '1' }, at: i * 15000, gem: 6, omci: { state: 'O5', mibSync: 9, resets: null }, ports: {
          0: { ifOutUcastPkts: '0', ifInBroadcastPkts: String(Math.floor(asks)) }, 3: { ifInUcastPkts: '0' },
          2: { ifInOctets: String(inn * i), ifOutOctets: String(bytes), ifInMulticastPkts: String(inn ? 3 * i : 0) } } });
        T = f.T;
      }
      return LC.linkCheck(f.f).finding;
    };
    ok(/router side sends/.test(held(1, 200).text) && /router side sends/.test(held(1, 0).text) && held(1, 0).cls === 'good',
       'traffic: broadcasts of the router side that the stick keeps back are said');
    ok(/normal while the router/.test(held(0, 200).text) && /normal while the router/.test(held(0.2, 0).text),
       'traffic: and without them, or with one a minute, the router may be off');
    /* Judged by the last three minutes, not by all the time the page was open. */
    ok([200, 0].every((inn) => /router side sends/.test(held((i) => (i < 240 ? 1 : 0), inn, 246).text)
      && /normal while the router/.test(held((i) => (i < 240 ? 1 : 0), inn, 256).text)),
       'traffic: broadcasts that stopped after an hour are not said for long');
    ok([200, 0].every((inn) => /normal while the router/.test(held((i) => (i < 240 ? 0 : 1), inn, 240).text)
      && /router side sends/.test(held((i) => (i < 240 ? 0 : 1), inn, 254).text)),
       'traffic: and ones that start after an hour of silence are said within minutes');
    ok(/router side sends/.test(held(1, 200, 40).text) && !/router side sends/.test(held(1, 200, 40, [34]).text)
      && !/router side sends/.test(held(1, 0, 40, [34]).text),
       'traffic: a frame that went out on the fibre in that time ends it');
    /* An hour with the router off, then 20 broadcasts a minute. */
    const off = walk(240, [0, 40, 3, 0, 0, 0]);
    const copy = () => ({ T: off.T.T, c: [...off.T.c] });
    w = walk(8, PADI, copy(), 240);
    ok(w.cls === 'good', 'traffic: a router just switched on is not blamed at once');
    w = walk(14, PADI, copy(), 240);
    ok(w.way === 'unanswered', 'traffic: and is told after three minutes, however long it was off');
    /* One sample over an hour, a computer that slept: a rate, not a total. */
    w = walk(20, (i) => [0, 0, 0, 0, 0, i % 4 ? 0 : 1]);
    w = walk(1, [0, 0, 0, 0, 0, 60], w.T, 260);
    ok(w.way === 'quiet', 'traffic: an hour of rare broadcasts in one sample is not a router that asks');
    /* A router that asks all along, on a computer that sleeps for an hour. */
    w = walk(20, PADI);
    w = walk(1, [0, 0, 0, 0, 0, 1200], w.T, 259);
    ok(w.way === 'unanswered' && w.cls === 'warn', 'traffic: a sleep of the computer is no silence of the router, so the warning stays');
  }

  const st = `onu state  : O5
mib sync   : 184
programming: on
rx dropped : length 0  devid 0  crc 0  (trailer odd, answered: 0)
mib resets : olt 4  local 1  olt in last 600 s 3  loop yes  (loops 1)
`;
  const o = LC.omciState(st);
  ok(o.state === 'O5' && o.mibSync === 184 && o.resets.olt === 4 && o.resets.local === 1
     && o.resets.recent === 3 && o.resets.windowS === 600 && o.resets.loop === true, 'omcicli state: parsed');
  ok(LC.omciState(st.replace(/^mib resets.*\n/m, '')).resets === null, 'omcicli state: an older omcid has no reset line');
  ok(LC.omciState('') === null && LC.omciState('usage: omcicli ...') === null, 'omcicli state: no answer is null');
  ok(LC.onuIdOf('-1') === null && LC.onuIdOf('7') === 7 && LC.onuIdOf(undefined) === undefined,
     'onu_id: none, a number, not reported');
  ok(LC.allocCount('5 282 794 1050 1306 538') === 5 && LC.allocCount(undefined) === null, 'alloc_ids: the count');
  ok(LC.o7Held('keep 1 held 1') && !LC.o7Held('keep 1 held 0'), 'o7_hold: held');

  const ports = (i, o) => ({ 2: { ifInOctets: String(i), ifOutOctets: String(o) } });
  const facts = { state: 'O5', los: false, rx: -18 };
  let t = LC.trackLink(null, { facts, st: { onu_id: '1' }, ports: ports(100, 100) });
  ok(t.f.traffic === null && t.f.onuId === 1 && t.f.stalled === false, 'tracker: the first poll has no traffic yet');
  t = LC.trackLink(t.T, { facts, st: {}, ports: ports(150, 120) });
  ok(t.f.traffic.in === 50 && t.f.traffic.out === 20 && t.f.idle === 0, 'tracker: bytes between two polls');
  t = LC.trackLink(t.T, { facts, st: {}, ports: ports(10, 10) });
  ok(t.f.traffic === null, 'tracker: a counter reset is no sample');
  let T = t.T;
  for (let i = 0; i < 3; i++) T = LC.trackLink(T, { facts, st: {}, ports: ports(10, 10) }).T;
  ok(T.idle === 3, 'tracker: quiet polls are counted');
  T = null;
  for (let i = 0; i < 4; i++) t = LC.trackLink(T, { facts: { state: 'O3', los: false, rx: -18 }, st: {}, ports: {} }), T = t.T;
  ok(t.f.stalled === true && t.f.onuId === undefined && t.f.ranged === undefined,
     'tracker: four polls before O5 are a stall; a stock image tracks no ranging');
  const o3 = { state: 'O3', los: false, rx: -18 };
  t = LC.trackLink(null, { facts: o3, st: { onu_id: '-1' }, ports: {} });
  t = LC.trackLink(t.T, { facts: o3, st: { onu_id: '-1' }, ports: {} });
  ok(t.f.ranged === false, 'tracker: no transition line and no ONU-ID is never ranged');
  t = LC.trackLink(t.T, { facts: o3, st: { onu_id: '-1', o3_o4: '1' }, ports: {} });
  ok(t.f.ranged === true, 'tracker: an O3 to O4 between two polls counts, though no poll saw it');
  t = LC.trackLink(t.T, { facts: o3, st: { onu_id: '-1', o3_o4: '1' }, ports: {} });
  ok(t.f.ranged === true, 'tracker: and is kept until the line is back in O5');
  t = LC.trackLink(t.T, { facts: { ...o3, state: 'O5' }, st: { onu_id: '2', o3_o4: '2' }, ports: {} });
  t = LC.trackLink(t.T, { facts: o3, st: { onu_id: '-1', o3_o4: '2' }, ports: {} });
  ok(t.f.ranged === true, 'tracker: a drop out of O5 counts as having got that far');

  /* How long O5 lasted, from the driver totals. SYNTHETIC totals with the
     shape of the three kinds of line reported: a drop 0.1 s after O5, one
     about 12 s after it, and a working line. */
  const seq = (list, T = null) => {
    let x = { T };
    for (const [state, ms, n, inState] of list) {
      x = LC.trackLink(x.T, { facts: { ...o3, state }, ports: {}, gem: undefined,
        st: { onu_id: '-1', in_state_s: String(inState), o5_ms: String(ms), ...(n ? { o5_o2: String(n) } : {}) } });
    }
    return { T: x.T, f: x.f, text: LC.linkCheck(x.f).finding.text, r: LC.linkCheck(x.f) };
  };
  const rep = (n, row) => Array.from({ length: n }, () => row);
  let q = seq(rep(4, ['O3', 14476, 53, 0]));
  ok(/drops it again in less than a second/.test(q.text) && /PLOAM password/.test(q.text), 'drops: O5 cut at once is the password first');
  q = seq(rep(4, ['O3', 6752, 2, 3]));
  ok(/after about 3 s/.test(q.text) && /vendor ID and the software and hardware versions/.test(q.text) && /ends it at once/.test(q.text),
     'drops: O5 cut after some seconds is the identity, also on a page opened after the drops');
  ok(/dropped 2 times after about 3 s in O5/.test(q.r.stages[1].evidence), 'drops: the evidence has the count and the length');
  q = seq(rep(4, ['O3', 3000, 2, 3]));
  ok(/PLOAM password/.test(q.text) && /vendor ID/.test(q.text), 'drops: between the two it names both');
  q = seq(rep(4, ['O3', 3400, 1, 3]));
  ok(q.f.drops.ms === null && /PLOAM password/.test(q.text) && /vendor ID/.test(q.text) && /dropped 1 time$/.test(q.r.stages[1].evidence),
     'drops: one drop is not enough to go by its length');
  q = seq(rep(4, ['O3', 120000 + 12 * 100, 13, 3]));
  ok(q.f.drops.ms === null && !/drops it again after about/.test(q.text) && /PLOAM password/.test(q.text),
     'drops: one long session and many short ones are not taken for some seconds each');
  q = seq(rep(4, ['O3', 120000 + 15 * 100, 16, 3]), q.T);
  ok(/less than a second/.test(q.text), 'drops: until the page has seen the short ones itself');
  q = seq(rep(4, ['O3', 6752, 0, 3]).map(([s, , , i]) => [s, 0, 0, i]));
  ok(/does not know this serial/.test(q.text), 'drops: a line that never reached O5 is still the serial number');
  /* In and out of O5 at every poll: never four polls outside it. */
  const flap = Array.from({ length: 8 }, (_, i) => (i % 2 ? ['O5', 12000 * i + 6000, i, 6] : ['O2', 12000 * i, i, 3]));
  q = seq(flap);
  ok(q.r.finding.cls === 'bad' && /after about 12 s/.test(q.text), 'drops: a line that keeps coming back to O5 is named after two minutes');
  q = seq(flap.slice(0, 5));
  ok(q.r.finding.cls !== 'bad', 'drops: not before, a boot can need a few tries');
  q = seq([['O5', 101000, 5, 100]], q.T);
  ok(q.r.finding.cls !== 'bad' && q.f.drops === null, 'drops: a minute in O5 clears it');
  /* The password is corrected: the line stays in O5, for longer than the refused tries. */
  const refusedPw = seq(rep(10, ['O3', 500, 5, 0]));
  ok(/less than a second/.test(seq([['O5', 600, 5, 0]], refusedPw.T).text), 'drops: a poll that lands in one of the short O5 changes nothing');
  ok(seq([['O5', 10500, 5, 10]], refusedPw.T).r.finding.cls === 'bad', 'drops: ten seconds are not enough, some are refused after 17');
  q = seq([['O5', 25500, 5, 25]], refusedPw.T);
  ok(q.r.finding.cls !== 'bad' && !/drops it again/.test(q.text), 'drops: an O5 that outlasts them is not called refused any more');
  ok(seq([['O3', 25700, 6, 1]], q.T).r.finding.cls === 'bad', 'drops: and is again when it drops');
  /* Then the serial number is changed to one the OLT does not know: no try at all any more. */
  ok(/less than a second/.test(seq(rep(12, ['O3', 500, 5, 180]), refusedPw.T).text), 'drops: a time without a try keeps what the tries said');
  ok(/does not know this serial/.test(seq(rep(30, ['O3', 500, 5, 450]), refusedPw.T).text), 'drops: minutes without a try, and it is the serial number');
  ok(/does not know this serial/.test(seq(rep(30, ['O3', 1e6, 6, 450]), seq([['O5', 1e6, 5, 300]], refusedPw.T).T).text),
     'drops: the same after a time that it worked');
  /* A page opened on a line that is refused, the poll in one of the short O5. */
  q = seq([['O5', 6000 * 50 + 2000, 50, 2]]);
  ok(/Registering/.test(q.text) && !/Operational/.test(q.text), 'drops: an O5 like the ones that were cut is not "Operational" yet');
  ok(!/Registering/.test(seq([['O5', 6000 * 50 + 30000, 50, 30]]).text), 'drops: past them it is');
  q = seq(flap);
  ok(seq([['O5', 12000 * 8 + 20000, 8, 20]], q.T).r.finding.cls === 'bad' && seq([['O5', 12000 * 8 + 30000, 8, 30]], q.T).r.finding.cls !== 'bad',
     'drops: with drops after 12 s it takes twice that');
  /* An outage: no try is possible without light, so nothing is blamed when it is back. */
  {
    const go = (T, facts, i, st = {}) => LC.trackLink(T, { facts: { ...o3, ...facts }, ports: {}, at: i * 15000,
      st: { onu_id: facts.state === 'O5' ? '2' : '-1', o5_ms: '9000000', in_state_s: '9000', ...st } });
    let x = { T: null }, i = 0;
    for (; i < 4; i++) x = go(x.T, { state: 'O5' }, i);
    for (; i < 64; i++) x = go(x.T, { state: 'O1', los: true }, i, { o5_o2: '1' });
    x = go(x.T, { state: 'O2' }, i++, { o5_o2: '1' });
    ok(/^Registering/.test(LC.linkCheck(x.f).finding.text), 'outage: with light back after 15 minutes the line is registering');
    for (let k = 0; k < 40; k++) x = go(x.T, { state: 'O2' }, i++, { o5_o2: '1' });
    const t = LC.linkCheck(x.f).finding.text;
    ok(/serial number/.test(t) && /was registered before/.test(t), 'outage: and ten minutes on, the serial number comes with the word that it was registered before');
  }
  /* The time that no try was possible is not time without a try: the line got as
     far as O5, so it is the password that is named, not the serial number. */
  for (const [what, dark] of [['no light', { state: 'O1', los: true }], ['O7', { state: 'O7' }]]) {
    let x = { T: null }, i = 0;
    const go = (facts, st) => { x = LC.trackLink(x.T, { facts: { ...o3, ...facts }, ports: {}, at: i++ * 15000, st: { onu_id: '-1', o5_ms: '9000000', in_state_s: '9000', ...st } }); };
    go({ state: 'O5' }, { onu_id: '2' });
    go({ state: 'O5' }, { onu_id: '2' });
    while (i < 40) go(dark, { o5_o2: '1' });
    go({ state: 'O2' }, { o5_o2: '1' });
    ok(/^Registering/.test(LC.linkCheck(x.f).finding.text), `outage: ${what} for ten minutes, then the line is registering`);
    for (let k = 0; k < 5; k++) go({ state: 'O2' }, { o5_o2: '1' });
    ok(/PLOAM password/.test(LC.linkCheck(x.f).finding.text) && !/serial/.test(LC.linkCheck(x.f).finding.text), `outage: ${what} does not make it a line that was never ranged`);
  }
  /* Light that fades out drops the line twice before it goes. */
  {
    let x = { T: null }, i = 0;
    const go = (facts, st) => { x = LC.trackLink(x.T, { facts: { ...o3, ...facts }, ports: {}, at: i++ * 15000, st: { onu_id: '-1', in_state_s: '9', ...st } }); };
    for (let k = 0; k < 4; k++) go({ state: 'O5' }, { onu_id: '2', o5_ms: '9000000', in_state_s: '9000' });
    go({ state: 'O2' }, { o5_ms: '9000000', o5_o2: '1' });
    go({ state: 'O2' }, { o5_ms: '9000400', o5_o2: '3' });
    for (let k = 0; k < 12; k++) go({ state: 'O1', los: true }, { o5_ms: '9000400', o5_o2: '3' });
    go({ state: 'O2' }, { o5_ms: '9000400', o5_o2: '3' });
    ok(/^Registering/.test(LC.linkCheck(x.f).finding.text), 'outage: drops just before it blame nothing when the light is back');
    for (let k = 0; k < 8; k++) go({ state: 'O2' }, { o5_ms: '9000400', o5_o2: '3' });
    ok(/less than a second/.test(LC.linkCheck(x.f).finding.text) && /was registered before/.test(LC.linkCheck(x.f).finding.text), 'outage: and are named when the line stays down');
  }
  /* A restart of the stick between two good polls: the OLT gets its two minutes again. */
  {
    let x = { T: null };
    const go = (i, s) => LC.trackLink(x.T, { facts: { ...o3, state: 'O5' }, ports: {}, at: i * 15000, gem: 0,
      omci: { state: 'O5', mibSync: 0, resets: null }, st: { onu_id: '2', o5_ms: String(s * 1000), in_state_s: String(s) } });
    for (let i = 0; i < 20; i++) x = go(i, 900 + 15 * i);
    ok(x.f.stalled === true, 'restart: a line without OMCI for minutes is stalled');
    x = go(25, 5);
    ok(x.f.stalled === false, 'restart: and one that is back in O5 for five seconds is not');
  }
  /* O5 without upstream grants: the driver leaves it after 30 s, then 60 s and more. */
  {
    const poll = (T, state, grants, i, gap = 15000, inS = 20) => LC.trackLink(T, { facts: { ...o3, state }, ports: {}, at: i * gap,
      st: { onu_id: state === 'O5' ? '2' : '-1', in_state_s: String(inS), o5_ms: '10000', ...(grants === null ? {} : { ds_grants: String(grants) }) } });
    const say = (x) => LC.linkCheck(x.f).finding.text;
    let x = { T: null };
    for (let i = 0; i < 2; i++) x = poll(x.T, 'O5', 500, i);
    ok(!/no time to send/.test(say(x)), 'grants: one poll without any is not enough');
    x = poll(x.T, 'O5', 500, 2);
    ok(/gives it no time to send/.test(say(x)) && !/vendor ID/.test(say(x)), 'grants: a line in O5 that gets none is told so');
    x = poll(x.T, 'O2', 500, 3);
    ok(/gives it no time to send/.test(say(x)), 'grants: and the drop that follows is not blamed on the identity');
    x = poll(x.T, 'O5', 900, 4, 15000, 3);
    x = poll(x.T, 'O5', 1400, 5, 15000, 9);
    ok(/gives it no time to send/.test(say(x)), 'grants: an O5 left and entered again between two polls does not end it');
    { let y = x; for (let i = 6; i < 30; i++) y = LC.trackLink(y.T, { facts: { ...o3, state: 'O2' }, ports: {}, at: i * 15000,
      st: { onu_id: '-1', in_state_s: '2', o5_ms: '10000', o5_o2: String(i), o3_o4: String(i) } });
    ok(!/no time to send/.test(say(y)), 'grants: a line that then fails for another reason is not told so for long'); }
    ok(!/no time to send/.test(say(poll(x.T, 'O5', 90000, 6))), 'grants: a line that is served again does');
    x = { T: null };
    let kept = true;
    for (let i = 0; i < 64; i++) { x = poll(x.T, 'O5', 500, i, 15000, 15 * i + 5); if (i > 2 && !/no time to send/.test(say(x))) kept = false; }
    ok(kept, 'grants: it is said for as long as an O5 of 16 minutes lasts');
    const cut = (T, i, n, g) => LC.trackLink(T, { facts: { ...o3, state: 'O5' }, ports: {}, at: i * 15000,
      st: { onu_id: '2', in_state_s: '20', o5_ms: '90000', o5_o2: String(n), ds_grants: String(g) } });
    x = { T: null };
    for (let i = 0; i < 3; i++) x = cut(x.T, i, 1, 500);
    x = cut(x.T, 3, 2, 900);
    ok(/no time to send/.test(say(x)), 'grants: a drop counted between two polls makes them two O5');
    x = { T: null };
    for (let i = 0; i < 9; i++) x = poll(x.T, 'O5', 500, i, 500);
    ok(!/no time to send/.test(say(x)), 'grants: polls within a second of each other say nothing');
    x = { T: null };
    for (let i = 0; i < 9; i++) x = poll(x.T, 'O5', null, i);
    ok(!/no time to send/.test(say(x)), 'grants: a driver without the counter says nothing');
  }
  /* Days in O5, then the OLT cuts it and starts to refuse it. */
  q = seq([['O5', 9e8, 0, 9e5], ['O3', 9.0001e8, 1, 2]]);
  ok(q.f.drops === null, 'drops: the end of a long session is not counted as a short one');
  q = seq(rep(4, ['O3', 9.0001e8 + 24000, 3, 2]), q.T);
  ok(/after about 12 s/.test(q.text), 'drops: but the short ones after it are');
  ok(/registered before, so if you changed nothing/.test(q.text), 'drops: a line that worked is not first told to change its settings');
  ok(!/registered before/.test(seq(rep(4, ['O3', 6752, 2, 3])).text), 'drops: and nothing of that on one that never settled');
  q = seq(rep(4, ['O3', 9.0001e8, 3, 2]));
  ok(q.f.drops === null, 'drops: a page opened after that has only the long average, and does not guess');
  ok(LC.trackLink(null, { facts: o3, st: { onu_id: '-1' }, ports: {} }).f.drops === null, 'drops: an older confd reports no totals');
}

const { parseL2 } = await import(join(root, 'web', 'l2.js'));
const L2 = readFileSync(join(root, 'scripts/fixtures/l2-table.txt'), 'utf8');
const l2rows = parseL2(L2);

ok(l2rows.length === 2, 'every learned address is found across the LUT stanzas');
ok(l2rows[0].MACAddress === '02:AA:BB:CC:DD:01', 'the address is read');
ok(l2rows[0].Spa === '2', 'the source port is zipped against its own header');
ok(l2rows[0].Vid === '1' && l2rows[0].State === 'Auto',
   'later columns line up too');
/* The capture ends on a header with no row under it. A parser that assumed
   a row always follows would invent an entry or throw. */
ok(l2rows.every((r) => r.MACAddress), 'a header with no row under it yields no entry');

/* SYNTHETIC, and deliberately not in scripts/fixtures/: no capture in hand
   shows an address learned on the host side, and inventing one to put beside
   the real ones is how a fixture stops being evidence. This exercises only the
   port-number-to-side mapping. */
const SYNTH = 'MACAddress        Spa Fid Age Vid  State  Ext  Hash\n'
            + '02:00:00:00:00:01 0   0   1   1    Auto   0    SVL\n';
ok(parseL2(SYNTH)[0].Spa === '0', 'a port-0 row parses the same way');
/* The second stanza of each entry has its own header (CtagIf Auth DaBlock...)
   and a row of words -- none of which is a MAC, so none of it may become an
   entry of its own. */
ok(!l2rows.some((r) => r.MACAddress === 'Dis'), 'the per-entry flag rows are not mistaken for addresses');
ok(parseL2('').length === 0, 'no output yields no rows');

/* odi-oss diag answers the same command with its own listing: one header,
   one line per row, a summary line before and after. The rows are its golden
   test's, not a capture -- scripts/fixtures/omci/README.md says so. */
const { members } = await import(join(root, 'web', 'l2.js'));
const L2OSS = readFileSync(join(root, 'scripts/fixtures/l2-table-odi-oss.txt'), 'utf8');
const ossrows = parseL2(L2OSS);
ok(ossrows.length === 3, 'odi-oss: every row is found, the summary lines are not');
ok(ossrows[0].MACAddress === '02:AA:BB:CC:DD:01' && ossrows[0].Spa === '2'
   && ossrows[0].Vid === '1' && ossrows[0].Age === '6' && ossrows[0].State === 'Auto',
   'odi-oss: the stock header words carry the same fields');
ok(ossrows[1].Spa === '0', 'odi-oss: a host-side address');
ok(ossrows[2].Type === 'mc' && ossrows[2].Ports === '0x1' && ossrows[2].State === 'Static',
   'odi-oss: a multicast group is marked, with its member mask');
ok(members('0x1') === 'host (port 0)', 'a member mask names the host side');
ok(members('0x5') === 'host (port 0), fibre (port 2)', 'and each member, in port order');
ok(members('0x0') === 'no ports', 'an empty mask says so');

/* The whole-flash download of System > Backup: a file is saved only when the
   whole answer arrived, and a refusal shows what the stick said. */
{
  const { wireRestore } = await import(join(root, 'web', 'restore.js'));
  const html = readFileSync(join(root, 'web', 'index.html'), 'utf8');
  const keep = [globalThis.fetch, doc.createElement, globalThis.Blob];
  const saved = [];
  let chunks, length, status, fail;

  doc.createElement = (t) => {
    const e = new El(t);
    if (t === 'a') e.click = () => saved.push(e.download);
    return e;
  };
  globalThis.Blob = class { constructor(p) { this.size = p.reduce((n, x) => n + x.length, 0); } };
  const asked = [];
  globalThis.fetch = async (path) => {
    asked.push(path);
    let i = 0;
    return {
      ok: status === 200, status,
      text: async () => 'no backup: /proc/mtd has no partition named env2\n',
      headers: { get: (k) => (k === 'Content-Length' ? String(length) : null) },
      body: { getReader: () => ({ read: async () => {
        if (i < chunks.length) return { done: false, value: chunks[i++] };
        if (fail) throw new TypeError('network error');
        return { done: true };
      } }) },
    };
  };
  wireRestore();
  const go = doc.querySelector('#flash-go');
  const run = async (s, len, parts, cut) => {
    [status, length, chunks, fail] = [s, len, parts, !!cut];
    saved.length = 0;
    await go.onclick();
    return textOf(doc.querySelector('#flash-out'));
  };
  let said = await run(200, 8, [new Uint8Array(5), new Uint8Array(3)]);
  ok(saved.length === 1 && /^odi-flash-stick\.example-\d{4}-\d\d-\d\d\.bin$/.test(saved[0]) && /Saved, 8 bytes/.test(said)
     && asked[0] === '/api/flash-backup' && go.disabled === false && go.dataset.busy === undefined,
  'flash backup: a whole answer is saved under a name with the stick and the day');
  said = await run(200, 8, [new Uint8Array(5)]);
  ok(saved.length === 0 && /nothing was saved/.test(said), 'flash backup: an answer short of its length saves nothing');
  said = await run(200, 8, [new Uint8Array(5)], true);
  ok(saved.length === 0 && /nothing was saved/.test(said), 'flash backup: a connection that breaks saves nothing');
  said = await run(500, 0, []);
  ok(saved.length === 0 && /no partition named env2/.test(said) && go.disabled === false,
     'flash backup: a refusal shows what the stick said and saves nothing');
  ok(/<p id="flash-locked"[^>]*hidden>/.test(html) && /<button id="flash-go" type="button">/.test(html)
     && /href="#system\/backup">whole flash<\/a>/.test(html),
     'flash backup: the button, its locked note and the link on the Firmware tab');
  [globalThis.fetch, doc.createElement, globalThis.Blob] = keep;
}

/* The two downloads of System > Backup share a two-column grid (.grid2) with
   the two password fields, so each button stands under a field, and the grid
   is one column on a phone. Both are plain buttons: the plain download is a
   button that downloads, not a link. */
{
  const html = readFileSync(join(root, 'web', 'index.html'), 'utf8');
  const css = readFileSync(join(root, 'web', 'style.css'), 'utf8');
  ok(/<div class="grid2">\s*<label>Password <input id="backup-pass"[^>]*><\/label>\s*<label>Again <input id="backup-pass2"[^>]*><\/label>[\s\S]*?<button id="backup-go" type="button" class="primary">[^<]*<\/button>\s*<button id="backup-plain" type="button">[^<]*<\/button>\s*<\/div>/.test(html)
     && /\.grid2 \{ display: grid; grid-template-columns: repeat\(2, max-content\)/.test(css)
     && /\.grid2 \{ grid-template-columns: minmax\(0, 1fr\); \}/.test(css),
     'backup: the two fields and the two downloads share a two-column grid, each button under a field, one column on a phone');
  ok(!/<a [^>]*id="backup-plain"/.test(html) && !/id="backup-plain"[^>]*class="[^"]*primary/.test(html),
     'backup: the plain download is no link and not styled as the primary action');
}

/* --- restoring a backup --------------------------------------------------- */
const { parseBackup, parseSwitches, classify, backupText, wireRestore, renderPlan, ticked, identityQuestion, applyAndRefresh: applyPairs } = await import(join(root, 'web', 'restore.js'));
const { encryptBackup } = await import(join(root, 'web', 'crypto.js'));

/* The shape `flash all` prints: hs first, then cs, both wrapped in <Dir>, with
   table rows distinguished only by an XML comment. */
const BACKUP = `
<Dir Name="HW_SETTING">
  <Value Name="GPON_SN" Value="ODI012345678"/>
  <Value Name="LAN_SDS_MODE" Value="4"/>
</Dir>
<Dir Name="MIB_TABLE">
  <Value Name="LAN_IP_ADDR" Value="192.168.0.3"/>
  <Value Name="VLAN_MANU_TAG_VID" Value="110"/>
  <Value Name="OMCI_CUSTOM_RDP" Value="4"/>
</Dir>
<Dir Name="SW_PORT_TBL"> <!--index=1-->
  <Value Name="PVID" Value="1"/>
</Dir>`;

const parsed = parseBackup(BACKUP);
ok(parsed.get('GPON_SN') === 'ODI012345678', 'a backup parses to name/value pairs');
ok(parsed.get('LAN_IP_ADDR') === '192.168.0.3', 'values from both stores are picked up');
ok(parsed.size === 6, 'every Value element is read, comments and Dir nesting included');
ok(parseBackup('not a backup at all').size === 0, 'a file that is not a backup yields nothing');

/* An encrypted backup: the right password gives the text, anything else gives
   a message and nothing to restore. Few rounds, the key derivation is tested
   elsewhere. */
{
  const msgs = { append(...n) { this.n.push(...n); }, n: [] };
  const sealed = encryptBackup(new TextEncoder().encode(BACKUP), 'secret', undefined, 200000);
  const plainBytes = new TextEncoder().encode(BACKUP);

  ok(backupText(plainBytes, '', msgs) === BACKUP, 'a plain backup is read as it is');
  ok(backupText(sealed, 'secret', msgs) === BACKUP, 'an encrypted backup is read with its password');
  ok(msgs.n.length === 0, 'and says nothing when it works');
  ok(backupText(sealed, 'wrong', msgs) === null && msgs.n.length === 1, 'a wrong password reads nothing and says so');
  ok(backupText(new TextEncoder().encode('not a backup'), '', msgs) === null && msgs.n.length === 2, 'a file that is no backup reads nothing');
  /* Valid padding is not proof of the right key: this is the one-in-256 case,
     where the plaintext is garbage that does not parse. */
  const garbage = encryptBackup(new TextEncoder().encode('garbage, no values here'), 'secret', undefined, 200000);
  ok(backupText(garbage, 'secret', msgs) === null && msgs.n.length === 3, 'decrypted text that is not a backup is refused');
}

/* VALUES has every key at '1', so everything in the backup differs. The point
   under test is WHERE each key lands. */
const plan = classify(parsed);
ok(plan.refused.includes('LAN_SDS_MODE'),
   'a SerDes key in a backup is refused, not restored');
ok(!plan.change.some(([n]) => n === 'LAN_SDS_MODE'),
   'and it never reaches the write list');
ok(plan.identity.some(([n]) => n === 'GPON_SN'),
   'identity keys are separated from ordinary ones');
ok(plan.change.some(([n]) => n === 'LAN_IP_ADDR'),
   'an ordinary key is queued for writing');
ok(!plan.change.some(([n]) => n === 'GPON_SN'),
   'and identity keys are not in that list unless asked for');

/* The only difference is a key that a restore never writes: named, not a match. */
{
  const keep = S.VALUES;
  S.VALUES = { ...S.VALUES, HOST_SERDES: 'fiber1g' };
  const said = (text) => { const host = doc.createElement('div'); return [renderPlan(classify(parseBackup(text)), host), host.textContent]; };
  const [go, text] = said('<Value Name="HOST_SERDES" Value="hisgmii"/>');
  ok(go === false && /Not restorable, and skipped: HOST_SERDES/.test(text) && !/matches/.test(text), 'restore: a backup that differs in HOST_SERDES alone is not a match: ' + text);
  ok(/Host port tries one before it is stored/.test(text) && !/Host port tries/.test(said('<Value Name="LAN_SDS_MODE" Value="99"/>')[1]),
     'restore: and it says where the page does set that key');
  ok(/matches what the stick already holds/.test(said('<Value Name="HOST_SERDES" Value="fiber1g"/>')[1]), 'restore: and one that does not differ is');
  S.VALUES = keep;
}

/* A key already holding the backup's value must not be rewritten: a restore
   that reports 184 writes tells you nothing about what actually changed. */
const same = classify(parseBackup('<Value Name="LAN_IP_ADDR" Value="1"/>'));
ok(same.same.includes('LAN_IP_ADDR') && same.change.length === 0,
   'a value that already matches is not rewritten');

/* What the daemon would refuse is said before anything is written, and the
   backup is judged as a whole: an address is checked against the mask in the
   same file, not the one on the stick. */
const inv = classify(parseBackup([
  '<Value Name="DNS1" Value="192.168.010.001"/>',
  '<Value Name="SNMP_SYS_NAME" Value="a&amp;b"/>',
  '<Value Name="LAN_IP_ADDR" Value="192.168.0.0"/>',
  '<Value Name="LAN_SUBNET" Value="255.255.255.0"/>',
  '<Value Name="VLAN_MANU_TAG_VID" Value="110"/>',
].join('\n')));
ok(inv.invalid.map(([n]) => n).sort().join() === 'DNS1,LAN_IP_ADDR,LAN_SUBNET,SNMP_SYS_NAME',
   'values the daemon would refuse are listed as skipped, not queued: ' + JSON.stringify(inv.invalid));
ok(inv.change.some(([n]) => n === 'VLAN_MANU_TAG_VID') && !inv.change.some(([n]) => n === 'DNS1'),
   'and the rest of the backup still restores');
{
  const plan = classify(parseBackup('<Value Name="VLAN_MANU_OUTER_VID" Value="4001"/><Value Name="SVLAN_TPID_8100" Value="1"/>'));
  ok(plan.change.some(([n, v]) => n === 'VLAN_MANU_OUTER_VID' && v === '4001'),
     'a backup with the outer VLAN of the stick restores it: ' + JSON.stringify(plan.change));
}
{
  const keep = { ...S.VALUES };
  const fw = S.FW;
  const one = '<Value Name="VLAN_CFG_TYPE" Value="1"/><Value Name="VLAN_MANU_MODE" Value="1"/>';
  const two = '<Value Name="VLAN_MANU_OUTER_VID" Value="4001"/><Value Name="SVLAN_TPID_8100" Value="1"/>';
  const vlan = (p) => p.change.filter(([k]) => /OUTER|TPID/.test(k)).join(' ');

  Object.assign(S.VALUES, { VLAN_MANU_OUTER_VID: '4001', SVLAN_TPID_8100: '1' });
  ok(vlan(classify(parseBackup(one))) === 'SVLAN_TPID_8100,0 VLAN_MANU_OUTER_VID,', 'restore: a one-tag backup takes the two-tag keys off, the TPID first');
  ok(vlan(classify(parseBackup(one + two))) === '', 'restore: a two-tag backup keeps them');
  ok(vlan(classify(parseBackup('<Value Name="VLAN_MANU_TAG_PRI" Value="1"/>'))) === '', 'restore: a file without the VLAN choice leaves them');
  Object.assign(S.VALUES, { VLAN_MANU_OUTER_VID: '', SVLAN_TPID_8100: '0' });
  ok(vlan(classify(parseBackup(one))) === '', 'restore: nothing to take off, nothing planned');
  S.FW = { ...fw, outer_vid: false };
  const old = classify(parseBackup(one + two));
  ok(vlan(old) === '' && old.invalid.map(([k]) => k).join() === 'VLAN_MANU_OUTER_VID,SVLAN_TPID_8100', 'restore: no TPID without the outer VLAN on an older firmware');
  ok(vlan(classify(parseBackup(one + '<Value Name="SVLAN_TPID_8100" Value="1"/>'))) === 'SVLAN_TPID_8100,1', 'restore: a TPID with no outer VLAN in the file is still restored');
  /* The OLT rules with two tags need the TPID alone, and no outer VLAN. */
  const byOlt = '<Value Name="VLAN_CFG_TYPE" Value="0"/><Value Name="VLAN_MANU_MODE" Value="0"/>';
  ok(vlan(classify(parseBackup(byOlt + two))) === 'SVLAN_TPID_8100,1', 'restore: with the rules of the OLT the TPID is restored without the outer VLAN');
  S.FW = fw;
  Object.assign(S.VALUES, { VLAN_CFG_TYPE: '0', VLAN_MANU_OUTER_VID: '', SVLAN_TPID_8100: '1' });
  const kept = classify(parseBackup(byOlt));
  ok(vlan(kept) === '' && /SVLAN_TPID_8100 is on and not in the file/.test(kept.notes.join()), 'restore: a file without the TPID does not take it off a line with the rules of the OLT, and says so');
  const said = doc.createElement('div');
  ok(renderPlan(kept, said) === (kept.change.length > 0) && /so it stays on/.test(textOf(said)), 'restore: the page shows that note');
  ok(vlan(classify(parseBackup(one))) === 'SVLAN_TPID_8100,0', 'restore: it goes when the file has the stick add one tag');
  Object.assign(S.VALUES, { VLAN_CFG_TYPE: '1', VLAN_MANU_OUTER_VID: '4001' });
  ok(vlan(classify(parseBackup(byOlt))) === 'SVLAN_TPID_8100,0 VLAN_MANU_OUTER_VID,', 'restore: and with the two tags of the stick');
  if (keep.VLAN_CFG_TYPE === undefined) delete S.VALUES.VLAN_CFG_TYPE; else S.VALUES.VLAN_CFG_TYPE = keep.VLAN_CFG_TYPE;
  for (const k of ['VLAN_MANU_OUTER_VID', 'SVLAN_TPID_8100']) if (k in keep) S.VALUES[k] = keep[k]; else delete S.VALUES[k];
}
const wide = classify(parseBackup('<Value Name="LAN_IP_ADDR" Value="192.168.1.0"/><Value Name="LAN_SUBNET" Value="255.255.0.0"/>'));
ok(wide.invalid.length === 0, 'an address is judged under the mask the backup carries (192.168.1.0 is a host on a /16): ' + JSON.stringify(wide.invalid));

/* The identity switch in a backup: its own comment line, read by its own
   pattern, invisible to parseBackup, so an old page still parses a new file. */
{
  const withSwitch = BACKUP + '\n<!-- odi-switch omci-identity.on=on -->\n';
  ok([...parseBackup(withSwitch)].join() === [...parsed].join(),
     'restore: the switch line is not a key for parseBackup (an older page parses a new file as before)');
  ok(parseSwitches(withSwitch).get('omci-identity.on') === true, 'restore: the switch line reads on');
  ok(parseSwitches(BACKUP + '<!-- odi-switch omci-identity.on=off -->').get('omci-identity.on') === false, 'restore: and off');
  ok(parseSwitches(BACKUP).size === 0, 'restore: a file with no switch line yields no switch (it is left alone)');
  ok(parseSwitches('<!-- odi-switch confd.auth=on --><!-- odi-switch omci-identity.on=maybe -->').size === 0,
     'restore: only the identity switch, and only on or off, is accepted');

  const keepFW = S.FW;
  S.FW = { switches: { 'omci-identity.on': false } };
  ok(classify(parsed, parseSwitches(withSwitch)).switches.join() === 'omci-identity.on,true',
     'restore: a switch that differs from the stick is in the plan');
  ok(classify(parsed, parseSwitches(BACKUP)).switches.length === 0, 'restore: no switch line, nothing planned');
  ok(classify(parsed, new Map([['omci-identity.on', false]])).switches.length === 0, 'restore: a switch that matches the stick is not planned');
  S.FW = { switches: {} };
  ok(classify(parsed, parseSwitches(withSwitch)).switches.length === 0, 'restore: an image that does not report the switch is not asked to set it');

  /* Per-row selection: nothing ticked by default, only ticked rows are taken,
     and the question names exactly them. */
  S.FW = { switches: { 'omci-identity.on': false } };
  const p2 = classify(parseBackup(BACKUP + '<Value Name="MAC_KEY" Value="00112233445566778899aabbccddeeff"/>'), parseSwitches(withSwitch));
  const host = doc.createElement('div');
  ok(renderPlan(p2, host) === true, 'restore: a plan with identity rows renders');
  ok(ticked(p2.identity).length === 0 && ticked(p2.switches).length === 0, 'restore: every identity row starts unticked');
  const boxes = [];
  const labels = [];
  const walk = (n) => {
    if (n && n.tagName === 'input') boxes.push(n);
    if (n && n.tagName === 'label') labels.push(n);
    for (const c of n.children || []) walk(c);
  };
  walk(host);
  ok(boxes.length === p2.identity.length + p2.switches.length && boxes.every((b) => b.type === 'checkbox'),
     'restore: one checkbox per identity row and switch, none for the ordinary rows: ' + boxes.length);
  const tick = (name) => { labels.find((l) => l.children[1].textContent.startsWith(name)).children[0].checked = true; };
  tick('GPON_SN');
  ok(ticked(p2.identity).map(([k]) => k).join() === 'GPON_SN' && ticked(p2.switches).length === 0,
     'restore: ticking one row selects that row and no other');
  tick('omci-identity.on');
  ok(ticked(p2.switches).length === 1, 'restore: the switch row has its own box');
  const q1 = identityQuestion(['GPON_SN'], []);
  ok(/GPON_SN/.test(q1) && !/MAC_KEY|ELAN_MAC_ADDR/.test(q1) && /same serial number/.test(q1),
     'restore: the question names the ticked key and keeps the serial warning, with no MAC line');
  const q2 = identityQuestion(['GPON_SN', 'MAC_KEY'], ['omci-identity.on']);
  ok(/MAC_KEY is unique to each stick/.test(q2) && /omci-identity\.on/.test(q2) && /same serial number/.test(q2),
     'restore: ticking MAC_KEY adds its own line, and the switch is named');
  const q3 = identityQuestion([], ['omci-identity.on']);
  ok(/omci-identity\.on/.test(q3) && !/same serial number/.test(q3),
     'restore: the switch alone is asked about without the serial warning');
  S.FW = keepFW;

  /* _confirm=identity only goes with a request that carries a ticked identity key. */
  const keepFetch = globalThis.fetch;
  const bodies = [];
  globalThis.fetch = async (path, opts) => {
    if (opts && opts.method === 'POST' && path === '/api/config') {
      bodies.push(new URLSearchParams(opts.body));
      return { ok: true, status: 200, json: async () => ({ results: [] }) };
    }
    if (String(path).startsWith('/api/values')) return { ok: true, status: 200, json: async () => ({ ...S.VALUES }) };
    return keepFetch(path, opts);
  };
  const filler = Array.from({ length: 12 }, (_, i) => ['VLAN_MANU_TAG_VID', String(100 + i)]);
  await applyPairs([...filler, ['GPON_SN', 'ODI012345678']], new Set(['GPON_SN']));
  ok(bodies.length === 2 && !bodies[0].has('_confirm') && bodies[1].get('_confirm') === 'identity',
     'restore: _confirm=identity is sent only with the request that carries a ticked identity key');
  bodies.length = 0;
  await applyPairs(filler, new Set());
  ok(bodies.length === 1 && !bodies[0].has('_confirm'), 'restore: no ticked identity key, no _confirm');
  globalThis.fetch = keepFetch;

  /* The real button: a file with a switch line, GPON_SN ticked and MAC_KEY not.
     The write carries GPON_SN with _confirm and no MAC_KEY, the question names
     only the ticked items, and the switch goes through /api/switch. */
  {
    const keepConfirm = globalThis.confirm;
    const keepFW2 = S.FW;
    const keepValues = S.VALUES;
    const asked = [];
    const sent = [];
    const keepSettings = S.SETTINGS;
    S.SETTINGS = { VLAN_MANU_TAG_VID: { name: 'VLAN_MANU_TAG_VID', action: 'omci', apply: 'live', reader: 'omcid' } };
    S.FW = { switches: { 'omci-identity.on': false } };
    S.VALUES = { ...S.VALUES, GPON_SN: 'OLD', MAC_KEY: 'a'.repeat(32) };
    globalThis.confirm = (t) => { asked.push(t); return true; };
    globalThis.fetch = async (path, opts) => {
      if (opts && opts.method === 'POST') {
        sent.push([path, new URLSearchParams(opts.body)]);
        return { ok: true, status: 200, json: async () => (path === '/api/switch' ? { ok: true, on: true } : { results: [] }) };
      }
      if (String(path).startsWith('/api/values')) return { ok: true, status: 200, json: async () => ({ ...S.VALUES }) };
      return keepFetch(path, opts);
    };
    const text = '<Value Name="GPON_SN" Value="ODI012345678"/><Value Name="MAC_KEY" Value="' + 'b'.repeat(32) + '"/>'
      + '<!-- odi-switch omci-identity.on=on -->';
    const bytes = new TextEncoder().encode(text);
    wireRestore();
    const fileEl = doc.querySelector('#restore-file');
    fileEl.files = [{ size: bytes.length, arrayBuffer: async () => bytes.buffer }];
    await fileEl.onchange();
    const goBtn = doc.querySelector('#restore-go');
    const out = doc.querySelector('#restore-out');
    const found = [];
    const look = (n) => { if (n && n.tagName === 'label' && n.children[0] && n.children[0].tagName === 'input') found.push(n); for (const c of n.children || []) look(c); };
    look(out);
    await goBtn.onclick();
    ok(sent.length === 0 && asked.length === 0, 'restore: with only identity rows and none ticked, nothing is asked or written');
    found.find((l) => l.children[1].textContent === 'GPON_SN').children[0].checked = true;
    found.find((l) => l.children[1].textContent.startsWith('omci-identity.on')).children[0].checked = true;
    await goBtn.onclick();
    const cfg = sent.find(([p]) => p === '/api/config');
    const sw = sent.find(([p]) => p === '/api/switch');
    ok(cfg && cfg[1].get('GPON_SN') === 'ODI012345678' && !cfg[1].has('MAC_KEY') && cfg[1].get('_confirm') === 'identity',
       'restore: only the ticked key is written, with _confirm, and the unticked MAC_KEY is not');
    ok(sw && sw[1].get('name') === 'omci-identity.on' && sw[1].get('on') === '1',
       'restore: the ticked switch is set through /api/switch');
    ok(asked.length === 1 && /GPON_SN/.test(asked[0]) && !/MAC_KEY/.test(asked[0]) && /omci-identity\.on/.test(asked[0]),
       'restore: the confirmation names exactly the ticked items');
    ok(/left alone: MAC_KEY/.test(out.textContent), 'restore: the unticked key is reported as left alone');
    const buttons = (n) => (n.tagName === 'button' ? [textOf(n)] : (n.children || []).flatMap(buttons));
    ok(buttons(out).filter((t) => /^Apply now/.test(t)).length === 1, 'restore: a restored OMCI setting or switch brings the button that applies it');
    S.SETTINGS = keepSettings;
    globalThis.confirm = keepConfirm;
    globalThis.fetch = keepFetch;
    S.FW = keepFW2;
    S.VALUES = keepValues;
  }

  /* What a restore leaves to apply. cfg: the names /api/config answers as
     written; sw: whether /api/switch takes the switch; on: the identity
     switch before. The identity rows are all ticked. */
  {
    const restored = async (text, { cfg = [], sw = true, on = false } = {}) => {
      const keep = [globalThis.confirm, globalThis.fetch, S.FW, S.VALUES, S.SETTINGS];
      S.SETTINGS = {
        VLAN_MANU_TAG_VID: { name: 'VLAN_MANU_TAG_VID', action: 'omci', apply: 'live', reader: 'omcid, on SIGHUP' },
        OMCI_SW_VER1: { name: 'OMCI_SW_VER1', action: 'omci', apply: 'internet', reader: 'omcid, on SIGHUP, with omci-identity.on' },
        NTP_SERVER: { name: 'NTP_SERVER', action: 'ntp', apply: 'restart', reader: 'svc-ntpd.sh' },
      };
      S.FW = { switches: { 'omci-identity.on': on } };
      S.VALUES = { ...S.VALUES, VLAN_MANU_TAG_VID: '10', OMCI_SW_VER1: 'OLD', NTP_SERVER: '' };
      globalThis.confirm = () => true;
      globalThis.fetch = async (path, opts) => {
        if (opts && opts.method === 'POST') {
          const body = path === '/api/switch' ? (sw ? { ok: true, on: true } : { ok: false, error: 'refused' })
            : { results: [...new URLSearchParams(opts.body).keys()].filter((k) => k !== '_confirm')
              .map((name) => (cfg.includes(name) ? { name, ok: true } : { name, ok: false, error: 'refused' })) };
          return { ok: true, status: 200, json: async () => body };
        }
        if (String(path).startsWith('/api/values')) return { ok: true, status: 200, json: async () => ({ ...S.VALUES }) };
        return keep[1](path, opts);
      };
      const bytes = new TextEncoder().encode(text);
      wireRestore();
      const fileEl = doc.querySelector('#restore-file');
      fileEl.files = [{ size: bytes.length, arrayBuffer: async () => bytes.buffer }];
      await fileEl.onchange();
      const out = doc.querySelector('#restore-out');
      const tick = (n) => { if (n && n.tagName === 'input' && n.type === 'checkbox') n.checked = true; for (const c of (n && n.children) || []) tick(c); };
      tick(out);
      await doc.querySelector('#restore-go').onclick();
      const buttons = (n) => (n.tagName === 'button' ? [textOf(n)] : (n.children || []).flatMap(buttons));
      const got = { apply: buttons(out).filter((t) => /^Apply now/.test(t)).length, text: out.textContent };
      [globalThis.confirm, globalThis.fetch, S.FW, S.VALUES, S.SETTINGS] = keep;
      return got;
    };
    const VID = '<Value Name="VLAN_MANU_TAG_VID" Value="20"/>';
    const SWITCH = '<Value Name="VLAN_MANU_TAG_VID" Value="10"/><!-- odi-switch omci-identity.on=on -->';
    ok((await restored(VID, { cfg: ['VLAN_MANU_TAG_VID'] })).apply === 1, 'restore: a restored OMCI key brings the Apply now button');
    ok((await restored(VID)).apply === 0, 'restore: not when the key was refused');
    ok((await restored('<Value Name="NTP_SERVER" Value="192.0.2.1"/>', { cfg: ['NTP_SERVER'] })).apply === 0, 'restore: nor a key that OMCI does not read');
    const TPID = '<Value Name="SVLAN_TPID_8100" Value="0"/>';
    ok(/restart the stick for it, also after Apply now/.test((await restored(VID + TPID, { cfg: ['VLAN_MANU_TAG_VID', 'SVLAN_TPID_8100'] })).text), 'restore: a TPID that went off asks for the restart');
    ok(!/restart the stick for it/.test((await restored(VID + TPID, { cfg: ['VLAN_MANU_TAG_VID'] })).text), 'restore: not when it was refused');
    const refused = await restored(SWITCH, { sw: false });
    ok(/omci-identity\.on: refused/.test(refused.text) && refused.apply === 0, 'restore: nor a switch that the stick refused');
    ok((await restored(SWITCH)).apply === 1, 'restore: a switch that was set does');
    /* A key that omcid reports only with the identity switch on. */
    const VER = '<Value Name="OMCI_SW_VER1" Value="V1.0-220923"/>';
    const off = await restored(VER, { cfg: ['OMCI_SW_VER1'] });
    ok(off.apply === 0 && /changes nothing on the line/.test(off.text), 'restore: an identity key with the switch off gets no Apply now, and the page says why');
    ok((await restored(VER, { cfg: ['OMCI_SW_VER1'], on: true })).apply === 1, 'restore: with the switch on it has');
    ok((await restored(VER + '<!-- odi-switch omci-identity.on=on -->', { cfg: ['OMCI_SW_VER1'] })).apply === 1,
       'restore: and with the switch restored beside it');
    ok((await restored(VER + VID, { cfg: ['OMCI_SW_VER1', 'VLAN_MANU_TAG_VID'] })).apply === 1, 'restore: or with a key that is reported whatever the switch');
  }

  /* What applying a restore runs and says. The stub holds a store, as the
     stick does; `answers` are what /api/apply says, in turn, then a success. */
  {
    const keep = [globalThis.confirm, globalThis.fetch, S.FW, S.VALUES, S.SETTINGS];
    const asked = [];
    const applied = [];
    let answers = [];
    let store = {};
    S.SETTINGS = Object.fromEntries(API['/api/settings'].map((x) => [x.name, x]));
    globalThis.confirm = (t) => { asked.push(t); return true; };
    globalThis.fetch = async (path, opts) => {
      const ans = (j, status = 200) => ({ ok: status === 200, status, json: async () => j });
      if (opts && opts.method === 'POST') {
        const f = new URLSearchParams(opts.body);
        if (path === '/api/apply') {
          applied.push(String(opts.body));
          const a = answers.shift() || { ok: true, applied: true, output: '' };
          return ans(a, a.status);
        }
        const kv = [...f].filter(([k]) => k !== '_confirm');
        if (path === '/api/switch') return ans({ ok: true, on: f.get('on') === '1' });
        store = { ...store, ...Object.fromEntries(kv) };
        return ans({ results: kv.map(([name, value]) => ({ name, ok: true, value })) });
      }
      if (String(path).startsWith('/api/values')) return ans({ ...store });
      return keep[1](path, opts);
    };
    const out = doc.querySelector('#restore-out');
    const all = (n, tag) => [...(n.tagName === tag ? [n] : []), ...(n.children || []).flatMap((c) => all(c, tag))];
    const button = (re) => all(out, 'button').find((b) => re.test(textOf(b)));
    const APPLY = /^Apply now/;
    const pick = async (kv, sw = '') => {
      const text = Object.entries(kv).map(([k, v]) => `<Value Name="${k}" Value="${v}"/>`).join('') + sw;
      const bytes = new TextEncoder().encode(text);
      wireRestore();
      const fileEl = doc.querySelector('#restore-file');
      fileEl.files = [{ size: bytes.length, arrayBuffer: async () => bytes.buffer }];
      await fileEl.onchange();
    };
    const restore = async (held, kv, { on = false, sw = '' } = {}) => {
      store = { ...keep[3], ...held };
      S.VALUES = { ...store };
      S.FW = { switches: { 'omci-identity.on': on } };
      answers = [];
      await pick(kv, sw);
      for (const box of all(out, 'input')) box.checked = true;
      await doc.querySelector('#restore-go').onclick();
      asked.length = applied.length = 0;
    };
    const TAG = { VLAN_CFG_TYPE: '1', VLAN_MANU_MODE: '1', VLAN_MANU_TAG_VID: '10', VLAN_MANU_TAG_PRI: '0' };

    /* What each mix of keys sends, and whether the outage is asked about. */
    const SN = { GPON_SN: 'ODIX00000002' };
    const OLDSN = { GPON_SN: 'ODIX00000001', OMCI_SW_VER1: 'OLD' };
    const VID = { VLAN_MANU_TAG_VID: '20' };
    const VER = { OMCI_SW_VER1: 'NEW' };
    for (const [what, kv, opts, cost] of [
      ['only VLAN keys', VID, {}, 'live'],
      ['VLAN keys and an identity key, the switch off', { ...VID, ...VER }, {}, 'live'],
      ['VLAN keys and an identity key, the switch on', { ...VID, ...VER }, { on: true }, 'internet'],
      ['only an identity key, the switch off', VER, {}, null],
      ['only an identity key, the switch on', VER, { on: true }, 'internet'],
      ['VLAN keys and the serial number', { ...VID, ...SN }, {}, 'internet'],
      ['VLAN keys and the switch', VID, { sw: '<!-- odi-switch omci-identity.on=on -->' }, 'internet'],
    ]) {
      await restore({ ...TAG, ...OLDSN }, kv, opts);
      const b = button(APPLY);
      if (b) await b.onclick();
      ok(applied.join() === (cost === 'live' ? 'what=omci-live' : cost ? 'what=omci' : ''), `restore: ${what}: ${applied.join() || 'nothing to apply'}`);
      ok(cost === 'internet' ? asked.length === 1 && /takes the fibre service down/.test(asked[0]) && /an earlier one too/.test(asked[0]) : !asked.length,
         `restore: ${what}: the outage is ${cost === 'internet' ? '' : 'not '}asked about`);
      ok(/changes nothing on the line/.test(out.textContent) === (cost === null), `restore: ${what}: ${cost ? 'does not say' : 'says'} that it changes nothing on the line`);
      ok(/Once OMCI is applied: The stick tags with VLAN 20 instead of 10/.test(out.textContent) === ('VLAN_MANU_TAG_VID' in kv),
         `restore: ${what}: the VLAN warning a save gives`);
    }
    /* The stock masks have no settings row, and omcid reads three of their bits. */
    const MASKS = { ...TAG, ...OLDSN, OMCI_CUSTOM_ME: '65536', OMCI_CUSTOM_MCAST: '0', OMCI_VEIP_SLOT_ID: '14' };
    for (const [what, kv, held, cost] of [
      ['bit 64 of OMCI_CUSTOM_ME', { OMCI_CUSTOM_ME: '65600' }, {}, 'omci'],
      ['bit 256 of OMCI_CUSTOM_ME, a VEIP slot stored', { OMCI_CUSTOM_ME: '65792' }, {}, 'omci'],
      ['bit 256 with the slot in the same file', { OMCI_CUSTOM_ME: '65792', OMCI_VEIP_SLOT_ID: '14' }, { OMCI_VEIP_SLOT_ID: '255' }, 'omci'],
      ['bit 256 without a slot', { OMCI_CUSTOM_ME: '65792' }, { OMCI_VEIP_SLOT_ID: '255' }, null],
      ['another bit of OMCI_CUSTOM_ME', { OMCI_CUSTOM_ME: '65540' }, {}, null],
      ['bit 1 of OMCI_CUSTOM_MCAST', { OMCI_CUSTOM_MCAST: '1' }, {}, 'omci-live'],
      ['another bit of OMCI_CUSTOM_MCAST', { OMCI_CUSTOM_MCAST: '2' }, {}, null],
      ['bit 64 and an identity key, the switch off', { OMCI_CUSTOM_ME: '65600', ...VER }, {}, 'omci'],
      ['bit 1 of the multicast mask and an identity key, the switch off', { OMCI_CUSTOM_MCAST: '1', ...VER }, {}, 'omci-live'],
    ]) {
      await restore({ ...MASKS, ...held }, kv);
      const b = button(APPLY);
      if (b) await b.onclick();
      ok(applied.join() === (cost ? 'what=' + cost : '') && !/changes nothing on the line/.test(out.textContent), `restore: ${what}: ${applied.join() || 'no Apply now'}`);
    }
    /* When each key takes effect: only what holds for the keys of this file. */
    {
      const flip = (k) => ({ [k]: '0' });
      const NOW = /read each time they are used: ([^.]*)\./, BOOT = /at the next reboot: ([^.]*)\./, ON = /once OMCI is applied: ([^.]*)\./;
      const says = (re) => (re.exec(out.textContent) || [])[1] || '';
      await restore({ ...TAG, ...OLDSN }, flip('OMCI_ACCEPT_REBOOT'));
      ok(says(NOW) === 'OMCI_ACCEPT_REBOOT' && !/reboot:|OMCI is applied/.test(out.textContent), 'restore: a key that acts at once is not put off to a reboot: ' + says(NOW));
      await restore({ ...TAG, ...OLDSN, OMCI_CUSTOM_RDP: '4' }, { ...flip('OMCI_ACCEPT_REBOOT'), ...VID, ...VER, ...flip('GPON_DYING_GASP'), NTP_SERVER: '192.0.2.9', OMCI_CUSTOM_RDP: '0' });
      ok(says(NOW) === 'OMCI_ACCEPT_REBOOT' && says(ON) === 'VLAN_MANU_TAG_VID' && says(BOOT).split(', ').sort().join() === 'GPON_DYING_GASP,NTP_SERVER'
         && /identity switch is off: OMCI_SW_VER1\./.test(out.textContent) && /1 of the written settings change nothing/.test(out.textContent),
         `restore: each key of a mixed file is named with its own moment: ${says(NOW)} | ${says(ON)} | ${says(BOOT)}`);
    }
    /* A serial number saved before and never applied: VLAN keys leave it alone. */
    await restore({ ...TAG, ...OLDSN }, VID);
    answers = [{ ok: false, applied: false, deferred: true, output: '' }];
    await button(APPLY).onclick();
    ok(applied.join() === 'what=omci-live' && !asked.length && /identity change saved earlier is waiting/.test(out.textContent),
       'restore: VLAN keys with an earlier identity change waiting: said, and not applied');
    await button(APPLY).onclick();
    ok(applied.join() === 'what=omci-live,what=omci' && asked.length === 1, 'restore: and then the full apply, which asks');
    /* An image, or a confd, that does not know the live apply. */
    for (const old of [{ ok: false, applied: false, unsupported: true, output: 'usage: apply.sh' }, { ok: false, error: 'what must be omci', status: 400 }]) {
      await restore({ ...TAG, ...OLDSN }, VID);
      answers = [old];
      await button(APPLY).onclick();
      ok(applied.join() === 'what=omci-live' && /cannot apply VLAN keys on their own/.test(out.textContent) && button(APPLY),
         'restore: an older firmware applies nothing and gets the full apply');
    }

    /* A failed apply: the values are stored, so the button is the only way on. */
    await restore({ ...TAG, OMCI_SW_VER1: 'OLD' }, { OMCI_SW_VER1: 'NEW' }, { on: true });
    answers = [{ ok: false, applied: false, error: 'omcid did not answer' }];
    await button(APPLY).onclick();
    ok(/Apply failed: omcid did not answer/.test(out.textContent) && button(APPLY),
       'restore: an Apply now that failed is offered again');
    await button(APPLY).onclick();
    ok(applied.join() === 'what=omci,what=omci' && !button(APPLY), 'restore: and goes once it worked: ' + applied.join());
    /* The same file again: nothing differs, and the stick says what waits. */
    applied.length = 0;
    await pick({ OMCI_SW_VER1: 'NEW' });
    ok(/Nothing to restore/.test(out.textContent) && !button(APPLY) && button(/^Apply what is stored/),
       'restore: the same file again offers to apply what is stored');
    answers = [{ ok: false, applied: false, deferred: true, output: '' }];
    await button(/^Apply what is stored/).onclick();
    ok(applied.join() === 'what=omci-live' && /identity change saved earlier is waiting/.test(out.textContent) && button(APPLY),
       'restore: live first; a change that re-registers the ONU gets the Apply now that asks');
    /* A VLAN change of an earlier restore whose apply failed still waits, and
       the file also differs in a key that offers no apply: the way on stays,
       before and after the write, and nothing says that nothing waits. */
    for (const kv of [VER, { OMCI_CUSTOM_ME: '65540' }]) {
      await restore(MASKS, { ...TAG, ...kv });
      ok(!button(APPLY) && button(/^Apply what is stored/) && !/nothing to apply/.test(out.textContent),
         `restore: ${Object.keys(kv)[0]} without an apply of its own keeps the way to apply what waits`);
    }
    /* The page cannot see that a VLAN change waits, so the button that would
       apply it at once says what the stored one does, before the click. */
    const WAITS = /If a VLAN change waits too, it is applied at once: /;
    await restore({ ...TAG, ...OLDSN }, VID);
    await pick(VID);
    ok(button(/^Apply what is stored/) && WAITS.test(out.textContent) && /the stick then tags with VLAN 20\. If the OLT does not carry VLAN 20/.test(out.textContent),
       'restore: the same file again, its VLAN not applied: Apply what is stored warns about it');
    await button(/^Apply what is stored/).onclick();
    ok(!WAITS.test(out.textContent) && /Applied/.test(out.textContent), 'restore: and the warning goes with the button');
    for (const [kv, re] of [[{ VLAN_MANU_MODE: '0' }, /the stick then changes no tag/], [{ VLAN_CFG_TYPE: '0' }, /the VLAN rules of the OLT then apply/]]) {
      await restore({ ...TAG, ...OLDSN }, kv);
      await pick(kv);
      ok(WAITS.test(out.textContent) && re.test(out.textContent), `restore: the same with ${Object.keys(kv)[0]} ${Object.values(kv)[0]}`);
    }
    await restore({ ...MASKS, ...TAG }, { OMCI_CUSTOM_MCAST: '1' });
    ok(button(APPLY) && WAITS.test(out.textContent) && /tags with VLAN 10/.test(out.textContent), 'restore: so does a live Apply now for another key');
    await restore({ ...TAG, ...OLDSN }, SN);
    ok(button(APPLY) && !WAITS.test(out.textContent), 'restore: not beside one that asks first, and says that it takes all along');
    /* A second press writes the rows ticked since, and only those. */
    {
      const go = doc.querySelector('#restore-go');
      store = { ...keep[3], ...TAG, ...OLDSN, MAC_KEY: 'a'.repeat(32) };
      S.VALUES = { ...store };
      S.FW = { switches: { 'omci-identity.on': false } };
      const stub = globalThis.fetch;
      const bodies = [];
      globalThis.fetch = async (path, opts) => {
        if (path === '/api/config') bodies.push([...new URLSearchParams(opts.body).keys()].join());
        return stub(path, opts);
      };
      await pick({ ...VID, ...SN, MAC_KEY: 'b'.repeat(32) });
      const box = (name) => all(out, 'label').find((l) => textOf(l).startsWith(name)).children[0];
      await go.onclick();
      ok(go.disabled === true && textOf(go) === 'Nothing to write' && /1 identity item was left alone|identity items were left alone/.test(out.textContent),
         'restore: with only unticked identity rows left, the button is off and says so');
      box('GPON_SN').checked = true;
      box('GPON_SN').onchange();
      ok(go.disabled === false && textOf(go) === 'Write 1 identity item', 'restore: ticking a row turns it on and it says what it writes: ' + textOf(go));
      await go.onclick();
      ok(bodies.join(' | ') === 'VLAN_MANU_TAG_VID | GPON_SN,_confirm' && store.GPON_SN === SN.GPON_SN, 'restore: and a second press writes the row ticked since: ' + bodies.join(' | '));
      ok(all(out, 'button').filter((b) => APPLY.test(textOf(b))).length === 1 && box('GPON_SN').disabled === true && !box('MAC_KEY').disabled,
         'restore: with one Apply now for both, and the written row closed');
      box('MAC_KEY').checked = true;
      box('MAC_KEY').onchange();
      await go.onclick();
      ok(go.disabled === true && bodies.length === 3, 'restore: once nothing is left, the button is off');
      globalThis.fetch = stub;
      const fileEl = doc.querySelector('#restore-file');
      fileEl.value = 'backup.xml';
      if (fileEl.onclick) fileEl.onclick();
      ok(fileEl.value === '', 'restore: opening the file dialog forgets the file, so the same one can be chosen again');
    }
    /* The write gets no answer: said, not left at "Writing". */
    {
      const stub = globalThis.fetch;
      globalThis.fetch = async (path, opts) => {
        if (path === '/api/config') throw new TypeError('Failed to fetch');
        return stub(path, opts);
      };
      let threw = false;
      try { await restore({ ...TAG, ...OLDSN }, VID); } catch (e) { threw = true; }
      ok(!threw && /Failed to fetch/.test(out.textContent) && /some settings may be written/.test(out.textContent) && !/ refused\./.test(out.textContent),
         'restore: a write without an answer says that some settings may be written');
      globalThis.fetch = stub;
    }
    /* One Apply now, not two buttons for the same thing. */
    await restore({ ...TAG, ...OLDSN }, { VLAN_MANU_TAG_VID: '10', ...SN });
    ok(button(APPLY) && !button(/^Apply what is stored/) && !/apply it here/.test(out.textContent),
       'restore: the Apply now of a ticked serial number replaces Apply what is stored');
    await pick({ NTP_SERVER: store.NTP_SERVER || '' });
    ok(!button(/^Apply what is stored/), 'restore: not for a file without an OMCI key');
    [globalThis.confirm, globalThis.fetch, S.FW, S.VALUES, S.SETTINGS] = keep;
    out.textContent = '';
  }

  /* The plain download button hands the browser a download link to /api/backup
     (the daemon names the file), and leaves no stray link in the page. */
  {
    const keepCreate = doc.createElement;
    const made = [];
    doc.createElement = (t) => {
      const e = keepCreate(t);
      if (t === 'a') { e.click = () => made.push({ href: e.href, download: e.download, inPage: !!PARENT.get(e) }); }
      return e;
    };
    wireRestore();
    doc.querySelector('#backup-plain').onclick();
    doc.createElement = keepCreate;
    const hit = made.find((m) => m.href);
    ok(hit && hit.href === '/api/backup' && hit.download === '' && hit.inPage,
       'backup: the plain download button clicks a download link to /api/backup, attached while it is clicked');
    ok(!doc.body.children.some((c) => c.tagName === 'a' && c.href === '/api/backup'),
       'backup: and the link is removed again');
  }
}

/* --- the OMCI_CUSTOM_* bitmask decode ------------------------------------ */
const { decodeMask } = await import(join(root, 'web', 'state.js'));

/* 4 is what the stock firmware ships with, and what Anime4000/RTL960x#41 has
   been asking about since 2022. The answer is one row of features.tsv. */
const rdp = decodeMask('OMCI_CUSTOM_RDP', '4');
ok(rdp && rdp.known.length === 1 && rdp.known[0].names[0] === 'ignore_conn_uniNode_check',
   'OMCI_CUSTOM_RDP=4 decodes to ignore_conn_uniNode_check');
/* 258 = 0x102: the SFU default, two bits, one of them served by two modules. */
const bdp = decodeMask('OMCI_CUSTOM_BDP', '258');
ok(bdp && bdp.known.length === 2, 'OMCI_CUSTOM_BDP=258 decodes to two bits');
ok(bdp.known.some((b) => b.bit === 0x100 && b.names.length === 2),
   'a bit carrying two plugins reports both');
/* The value is decimal; a hex-looking string must not silently read as 0x. */
ok(decodeMask('OMCI_CUSTOM_ME', '65536').known[0].names[0] === 'accept_invalid_pq_instance_id',
   'OMCI_CUSTOM_ME=65536 is read as decimal');
const unk = decodeMask('OMCI_CUSTOM_RDP', '8');
ok(unk && unk.known.length === 0 && unk.unknown[0] === 8,
   'a bit with no plugin in this image is reported, not dropped');
ok(decodeMask('LAN_IP_ADDR', '1') === null, 'a key that is not a mask decodes to nothing');

/* --- the ME parser, against captured device output ----------------------- */
const { parseOmci, attr } = await import(join(root, 'web', 'omci.js'));

const p84 = parseOmci(OMCI[84]);
ok(p84.name === 'VlanTagFilterData', 'ME 84 reports the table name the device printed');
ok(p84.instances.length === 2, 'ME 84 yields both filter instances');
ok(p84.instances[0].id === '0x04', 'ME 84 EntityID (capital D) is picked up');
ok(attr(p84.instances[0], 'FwdOp') === '0x10', 'an attribute survives with its value');

const p171 = parseOmci(OMCI[171]);
ok(p171.instances.length === 1, 'ME 171 yields one instance');
ok(p171.instances[0].id === '0x02', 'ME 171 EntityId (lowercase d) is picked up too');
const idx = p171.instances[0].groups.find((g) => /^INDEX/.test(g.label));
ok(!!idx, 'the ReceivedFrameVlanTaggingOperTable rows are grouped by INDEX');
ok(idx.attrs.some(([k, v]) => k === 'Treatment Inner' && /VID 1600/.test(v)),
   'a keyless table row keeps its multi-word key');

/* The decoded page, on the same bytes. The claim under test is the one the
   page leads with: the OLT calls it 35 on your side and 1600 on the fibre. */
const { renderServices } = await import(join(root, 'web', 'services.js'));
/* The ME 171 card, one string per rule line ("from -> to priority"). */
const ruleLines = (n, out = []) => {
  if (n.classList && n.classList.contains('me-rule'))
    out.push(n.children.map(function part(c) {
      return c.classList && c.classList.contains('me-result')
        ? c.children.map(part).join(' ') : textOf(c);
    }).join(' '));
  else for (const c of n.children || []) ruleLines(c, out);
  return out;
};
/* The tables are in a fold and read only while it is open: open for the checks
   of what they say, the fold itself is checked further down. */
const fold = doc.querySelector('#services-tables');
fold.open = true;
await renderServices(true);
const cards = doc.querySelector('#services-cards');
const tables = doc.querySelector('#services-table-cards');
ok(cards.children.length === 1 && tables.children.length === 7, 'the Services tab renders the lanes, and a card per table in the fold');
const text = JSON.stringify([cards, tables], (k, v) => (k === 'classList' ? undefined : v));
ok(/VLAN 1600/.test(text), 'the translation card names the VLAN on the fibre');
ok(ruleLines(tables).includes('VLAN 35 → VLAN 1600') && /expects VLAN 1600 on the fibre and calls it VLAN 35/.test(text),
   'ME 171: a single-tag rule that swaps the VID reads as a translation');
ok(/allows these VLANs on this line: 75, 1600/.test(text),
   'the filter card lists the VLANs the OLT permits');

/* Captured from our own sticks, so these assert what the DEVICE says. */
ok(/ODI|V1\.0-220923/.test(text), 'the software-image card shows a version');
ok(/running/.test(text) && /committed/.test(text),
   'Active and Committed are read -- the card assumed IsActive/IsCommitted and showed neither');
ok(/HWTC/.test(text), 'the OLT vendor code is decoded from its hex word');
ok(/carries both the physical Ethernet UNI and the VEIP/.test(text),
   'ISP1: the bridge carries the UNI and the VEIP');

/* The same card on the other line, which is the difference that matters. */
OMCI[47] = OMCI_ISP2_47;
await renderServices(true);
const isp2Text = JSON.stringify(doc.querySelector('#services-table-cards'),
                                (k, v) => (k === 'classList' ? undefined : v));
ok(/carries the VEIP, not the physical port/.test(isp2Text),
   'ISP2: the bridge carries the VEIP alone');
OMCI[47] = fx('47-MacBriPortCfgData-isp1.txt');


/* ISP1's real ME 171: one row tags untagged frames, the other four discard.
   Their treatment priority is 15 (adds no tag), which once read as "VLAN 0";
   then, with RemoveTags ignored, the discard rows read as "no tag added",
   the opposite of what they do. */
OMCI[171] = OMCI_ISP1_171;
await renderServices(true);
const isp1Rules = ruleLines(tables);
ok(isp1Rules.length === 5, 'ISP1 ME 171: five rule lines');
ok(isp1Rules.filter((l) => l === 'other double-tagged → dropped').length === 2
   && isp1Rules.filter((l) => l === 'other tagged → dropped').length === 2,
   'ME 171: RemoveTags 3 reads as dropped, for the default rows of each tag count');
ok(isp1Rules[0] === 'untagged → VLAN 1 priority 0', 'ME 171: untagged frames get VLAN 1, priority 0');
ok(!isp1Rules.some((l) => /VLAN 0|VLAN 4096|no tag added|priority 1[45]/.test(l)),
   'and never VLAN 0, VLAN 4096, "no tag added" or a filter sentinel as a priority');

/* odi-oss #520: what an OLT built at OMCC 160, a tag added outside the
   router tag (QinQ) and untagged frames tagged. The card once printed every
   row as "any VLAN", the default-rule marker 14 as "priority 14", and the
   discard row as "no tag added". */
OMCI[171] = fx('171-qinq.txt');
await renderServices(true);
const qinq = ruleLines(tables);
const want = [
  'other double-tagged → adds VLAN 1001',
  'other tagged → adds VLAN 1001',
  'untagged → VLAN 101 priority 0',
  'untagged → dropped',
  'untagged → VLAN 99 priority 5',
];
ok(JSON.stringify(qinq) === JSON.stringify(want), 'ME 171 at OMCC 160: each row reads as the stick applies it');
if (JSON.stringify(qinq) !== JSON.stringify(want)) console.log(qinq);
const qinqText = textOf(tables);
ok(!/expects VLAN/.test(qinqText), 'a tag added outside is not described as a translation');

/* odi-oss #669: an OLT that rewrites VLAN 7 to 196, on double-tagged and
   single-tagged frames. A rewrite removes a tag and adds one, so it never
   reads "adds", and the note describes this firmware (VLAN config mode). */
OMCI[171] = fx('171-rewrite.txt');
await renderServices(true);
const rw = ruleLines(tables);
const wantRw = [
  'VLAN 7 priority 7 outside any VLAN → VLAN 196 priority 0',
  'VLAN 7 priority 5 outside any VLAN → VLAN 196 priority 5',
  'VLAN 7 priority 7 → VLAN 196 priority 0',
  'VLAN 7 priority 5 → VLAN 196 priority 5',
  'untagged → dropped',
  'other double-tagged → dropped',
  'other tagged → dropped',
];
ok(JSON.stringify(rw) === JSON.stringify(wantRw), 'ME 171 rewrite rows: double-tagged reads like single-tagged, drops stay drops');
if (JSON.stringify(rw) !== JSON.stringify(wantRw)) console.log(rw);
const rwText = textOf(tables);
ok(/calls it VLAN 7 on your side/.test(rwText), 'the rewrite still leads with the translation');
ok(/With Automatic the stick applies these rules: your router tags VLAN 7 and the stick sends it as VLAN 196 on the fibre/.test(rwText)
   && /sends untagged frames where the stick adds the VLAN, and tags VLAN 196 where the stick passes it on\./.test(rwText),
   'the translation note names the choices of Config, VLAN');
ok(!/Realtek|most common thing to get wrong|try the other/.test(rwText), 'the stale chipset note is gone');
ok(!rw.some((l) => /adds/.test(l)), 'a rewrite never says adds');

OMCI[171] = fx('171-ExtVlanTagOperCfgData.txt');

/* --- a MIB service that has stopped answering --------------------------- */
const { unavailable } = await import(join(root, 'web', 'omci.js'));
ok(unavailable({ ok: true, raw: '', instances: [] }) !== null,
   'empty output is reported as unavailable, not as an empty table');
ok(unavailable({ ok: true, raw: 'TableId [1] Name: Anig!\n', instances: [] }) !== null,
   'a table listing in place of the table asked for is reported too');
ok(unavailable({ ok: true, raw: OMCI[84], instances: parseOmci(OMCI[84]).instances }) === null,
   'a real dump is not mistaken for a failure');

/* --- the MIB browser: tables, then entities, then attributes ----------- */
{
  const p84rows = parseOmci(OMCI[84]).instances;
  ok(p84rows.length === 2 && p84rows[0].raw.includes('EntityID: 0x04') && !p84rows[0].raw.includes('0x05'),
     'each parsed entity keeps its own raw lines, and only its own');

  const { renderMeBrowser, CATALOG } = await import(join(root, 'web', 'mebrowser.js'));
  const rowsOf = (sel) => doc.querySelector(sel).children.filter((node) => node.tagName === 'button');
  await renderMeBrowser();
  ok(rowsOf('#me-tables-list').length === CATALOG.length && CATALOG.length >= 82,
     `the MIB browser lists all ${CATALOG.length} classes`);
  ok(new Set(CATALOG.map((table) => table.classId)).size === CATALOG.length, 'each class id once');
  ok(CATALOG.every((table) => Number.isInteger(table.classId) && table.title && table.name),
     'every class has an id, an official name and a table name');
  ok(CATALOG.every((table) => table.query === String(table.classId)), 'every class is asked for by its id');
  const named = (id) => CATALOG.find((table) => table.classId === id);
  ok(named(268).title === 'GEM port network CTP' && named(263).title === 'ANI-G'
     && named(46).title === 'MAC bridge configuration data' && named(65529).title === 'ONU capability',
     'official names, including the classes the stock firmware lacks (46) and ours adds');
  ok(CATALOG.filter((table) => table.name === 'LargeString').map((table) => table.classId).join() === '157,307',
     'LargeString is two classes, 157 and 307, and two rows');
  const { meProblem } = await import(join(root, 'web', 'validate.js'));
  ok(CATALOG.every((table) => meProblem(table.query) === null),
     'every class id is one /api/omci accepts');
  ok(textOf(rowsOf('#me-tables-list').find((row) => textOf(row).startsWith('268'))).includes('GEM port network CTP')
     && textOf(rowsOf('#me-tables-list').find((row) => textOf(row).startsWith('268'))).includes('GemPortCtp'),
     'a row shows the official name and, under it, the table name');
  ok(rowsOf('#me-entities-list').length === 2, 'the default table (84) opens with its two entities');
  ok(textOf(doc.querySelector('#me-attrs-body')).includes('VID 75'), 'and the first entity\'s attributes');

  const table47 = rowsOf('#me-tables-list').find((row) => textOf(row).includes('MacBriPortCfgData'));
  await table47.onclick();
  const entities47 = parseOmci(OMCI[47]).instances;
  ok(rowsOf('#me-entities-list').length === entities47.length && entities47.length > 1,
     'opening a table lists every entity in its dump');
  rowsOf('#me-entities-list')[1].onclick();
  ok(doc.querySelector('#me-n-attrs').textContent.includes(
       '0x' + parseInt(entities47[1].id, 16).toString(16).padStart(4, '0')),
     'picking an entity shows that entity\'s attributes');
  doc.querySelector('#me-view-raw').onclick();
  ok(textOf(doc.querySelector('#me-attrs-body')) === entities47[1].raw, 'the raw view is that entity as printed');
  doc.querySelector('#me-view-parsed').onclick();
  ok(textOf(rowsOf('#me-tables-list').find((row) => textOf(row).includes('MacBriPortCfgData'))).endsWith(String(entities47.length)),
     'the table row counts the entities it read');

  doc.querySelector('#me-filter').value = '17';
  doc.querySelector('#me-filter').oninput();
  ok(rowsOf('#me-tables-list').some((row) => textOf(row).includes('ExtVlanTagOperCfgData'))
     && rowsOf('#me-tables-list').length < CATALOG.length, 'the filter matches a class id');
  doc.querySelector('#me-filter').value = 'gem port network';
  doc.querySelector('#me-filter').oninput();
  ok(rowsOf('#me-tables-list').some((row) => textOf(row).startsWith('268')), 'the filter matches an official name');
  doc.querySelector('#me-filter').value = 'macbriportcfg';
  doc.querySelector('#me-filter').oninput();
  ok(rowsOf('#me-tables-list').length === 1 && textOf(rowsOf('#me-tables-list')[0]).startsWith('47'),
     'and the vendor table name');
  doc.querySelector('#me-filter').value = '';
  doc.querySelector('#me-filter').oninput();
}

/* --- the odi-oss omcid dump shape -------------------------------------- */
/* SYNTHETIC, and not in scripts/fixtures/omci/: no capture of it is in hand
   yet. Built from the printf in odi-oss src/omci/respond/show.c (cli_row)
   and the first line a live stick answered for ME 268 ("268 GemPortCtp 1",
   then "    PortID 0fff ..."), which the Services card used to call "The
   OLT has not created any". It proves the parser reads that shape, and
   nothing about which attributes a real line carries. */
const ODI268 = [
  '268 GemPortCtp 1',
  '    PortID                   0fff',
  '    TcAdapterPtr             8000',
  '    Direction                03',
  '268 GemPortCtp 2',
  '    PortID                   0402',
  '    TcAdapterPtr             8001',
  '2 rows', '',
].join('\n');
const p268 = parseOmci(ODI268);
ok(p268.name === 'GemPortCtp' && p268.instances.length === 2 && p268.rows === 2,
   'odi-oss: every row is read, and the row count');
ok(attr(p268.instances[0], 'PortID') === '0x0fff' && Number(attr(p268.instances[1], 'PortID')) === 1026,
   'odi-oss: attribute bytes read as numbers');
const pVer = parseOmci('7 SWImage 0\n    Version                  56312e302d3232303932330000000000\n    Active                   01\n1 row\n');
ok(attr(pVer.instances[0], 'Version') === 'V1.0-220923', 'odi-oss: a string attribute reads as its text');

/* A table attribute in the same shape (odi-oss show.c, cli_table): the name on
   a line of its own after every plain attribute, then one numbered row a line,
   and an empty table as the name alone. The row values are group rows an OLT
   wrote to a multicast IW TP; the entity ids and the row number 10 (a second
   digit, to pin the number column) are made up, so this is not a capture. */
const ODI281 = [
  '281 MultiGemIwTp 6',
  '    GemCtpPtr                0005',
  '    IwOpt                    00',
  '    IPv4MCastAddrTable',
  '       0  0fff0009e00001bbe00001bb',
  '       1  0fff0011e06f6f01e06f6f01',
  '      10  0fff0000e0000000efffffff',
  '    IPv6MCastAddrTable',
  '281 MultiGemIwTp 7',
  '    GemCtpPtr                0006',
  '    IPv4MCastAddrTable',
  '2 rows', '',
].join('\n');
const p281 = parseOmci(ODI281);
const g281 = p281.instances[0].groups;
ok(p281.instances.length === 2 && p281.rows === 2 && p281.name === 'MultiGemIwTp',
   'odi-oss table: both entities are read, with the row count');
ok(attr(p281.instances[0], 'GemCtpPtr') === '0x0005' && p281.instances[0].attrs.length === 2,
   'odi-oss table: the plain attributes stay plain, none taken into a table block');
ok(g281.length === 2 && g281[0].label === 'IPv4MCastAddrTable' && g281[0].attrs.length === 3
   && g281[0].attrs[2][0] === '10' && g281[0].attrs[2][1] === '0fff0000e0000000efffffff'
   && g281[1].label === 'IPv6MCastAddrTable' && g281[1].attrs.length === 0,
   'odi-oss table: rows are numbered under their table name, an empty table has none');
ok(p281.instances[1].groups.length === 1 && p281.instances[1].groups[0].attrs.length === 0,
   'odi-oss table: an entity with an empty table still ends at the next header');

const SAVED = { 7: OMCI[7], 262: OMCI[262], 268: OMCI[268] };
OMCI[268] = ODI268;
OMCI[262] = '0 rows\n';
OMCI[7] = '0 rows\n';
await renderServices(true);
const odiText = JSON.stringify(doc.querySelector('#services-table-cards'),
                               (k, v) => (k === 'classList' ? undefined : v));
ok(/2 provisioned, by GEM port id: 4095, 1026/.test(odiText),
   'the GEM port card reads the odi-oss shape instead of reporting none');
ok(!/has not provisioned any|has not created any/.test(odiText),
   'an ONU-created entity answering 0 rows is never reported as none');
ok((odiText.match(/Could not read/g) || []).length >= 2,
   'it is reported as a read that came back incomplete');
OMCI[262] = '';
OMCI[268] = '0 rows\n';
await renderServices(true);
const noneText = JSON.stringify(doc.querySelector('#services-table-cards'),
                                (k, v) => (k === 'classList' ? undefined : v));
ok(/The MIB holds none/.test(noneText), 'a good empty read of an OLT-created table says none');
Object.assign(OMCI, SAVED);

/* `omcicli services`: the rows odi-oss src/omci/services-test.sh expects from
   its fixture, so the shape is the daemon's own, not one written for this. */
{
  const { parseServices } = await import(join(root, 'web', 'services.js'));
  const SVC = [
    'service id=1 state=live dir=3 kind=forward uni_mask=1 rule_gen=4 us_gem=20 ds_gem=20 tcont_me=? outer_action=pass inner_action=pass wan_outer=? wan_inner=37 pon_outer=? pon_inner=37 vlan_me=? gem_ctp_me=?',
    'service id=4 state=pending dir=3 kind=forward uni_mask=1 rule_gen=4 us_gem=? ds_gem=? tcont_me=? outer_action=? inner_action=? wan_outer=? wan_inner=? pon_outer=? pon_inner=? vlan_me=? gem_ctp_me=?',
    'service id=5 state=live dir=2 kind=forward uni_mask=1 rule_gen=7 us_gem=? ds_gem=20 tcont_me=? outer_action=pop inner_action=pass wan_outer=none wan_inner=tagged pon_outer=81 pon_inner=tagged vlan_me=? gem_ctp_me=?',
    'summary live=2 pending=1 dry_run=0 rebuild_pending=0', '',
  ].join('\n');
  const ps = parseServices(SVC);
  {
    const { refusedRules, servicesCard } = await import(join(root, 'web', 'services.js'));
    const w = (sum) => { const raw = SVC.replace('rebuild_pending=0', 'rebuild_pending=0' + sum); return [refusedRules(parseServices(raw)), textOf(servicesCard({ ok: true, raw }))]; };
    const [n2, t2] = w(' refused=2');
    ok(n2 === 2 && /2 VLAN tables of your ISP could not be applied, so the frames pass unchanged/.test(t2)
       && /choose the VLAN by hand/.test(t2), 'services: refused tables are said on the card');
    ok(['', ' refused=0', ' refused=x', ' later_key=5'].every((x) => { const [n, t] = w(x); return n === 0 && !/of your ISP/.test(t); }),
       'services: nothing without the key, with 0, or with a key the page does not know');
    ok(refusedRules(null) === 0, 'services: nothing when the verb gave no answer');
  }
  ok(ps.rows.length === 3 && ps.rows[0].wan_inner === '37' && ps.rows[2].pon_outer === '81' && ps.summary.pending === '1',
     'services: each line and the summary are read as printed');
  ok(parseServices('') === null && parseServices('unknown command: services\n') === null,
     'services: an answer without a summary line is no answer');

  /* odi-oss in partition 1: image 0 is the running one for the OLT there too. */
  {
    const keepEnv = API['/api/firmware'].env;
    const keep7 = OMCI[7];
    const card = async (active, me7) => {
      API['/api/firmware'].env = { ...keepEnv, sw_active: active };
      OMCI[7] = me7;
      await renderServices(true);
      return textOf(tables);
    };
    const row = (id, on, ver) => `EntityID: 0x0${id}\nActive: ${on}\nCommitted: ${on}\nValid: 1\nVersion: ${ver}\n`
      + '=================================\n';
    const me7 = (a, va, vb) => 'SWImage\n=================================\n' + row(0, a === 0 ? 1 : 0, va) + row(1, a === 1 ? 1 : 0, vb);
    const p1 = await card('1', me7(0, '0.0.0', 'V1.0-220923'));
    ok(/and then OMCI_SW_VER1 for this image/.test(p1) && !/Matches what partition/.test(p1),
       'software version: in partition 1 the key is the one of the image the OLT sees running');
    ok(/OMCI_SW_VER2 for this image/.test(await card('1', me7(1, 'X', '0.0.0'))), 'software version: and image 1 has its own key');
    ok(/Matches what partition 1 holds/.test(await card('1', me7(0, 'V1.0-220923', '0.0.0'))), 'software version: the running image decides the match');
    API['/api/firmware'].env = keepEnv;
    OMCI[7] = keep7;
  }

  OMCI.services = SVC;
  await renderServices(true);
  const host = doc.querySelector('#services-cards');
  const st = textOf(host.children[0]);
  ok(host.children.length === 1 && /What the stick does with each service/.test(st) && /Every rule omcid installed \(3\)/.test(st),
     'services: the card comes first, with the rule list folded in it');
  ok(/\? \/ 37/.test(st) && /none \/ tagged/.test(st) && /81 \/ tagged/.test(st) && /20 \/ 20/.test(st),
     'services: the tags and GEM ports are shown as omcid printed them, ? included');
  ok(/both/.test(st) && /downstream/.test(st), 'services: the direction is named');
  ok(/1 pending: omcid could not remove/.test(st), 'services: a pending rule is called out');

  OMCI.services = 'summary live=0 pending=0 dry_run=0 rebuild_pending=0\n';
  await renderServices(true);
  ok(host.children.length === 1 && /has no VLAN rule installed/.test(textOf(host.children[0])),
     'services: no rule installed says so');

  OMCI.services = { raw: '', ok: false, error: 'services needs the odi-oss omcid' };
  await renderServices(true);
  ok(host.children.length === 1 && /Not reported by this firmware.*open the tables below/.test(textOf(host.children[0])) && !/omcid has no VLAN rule/.test(textOf(host)),
     'services: an image without the verb is said to be one, not to have no service');
  delete OMCI.services;
}

/* The service lanes. SYNTHETIC rows in the shape `omcicli services` prints,
   each with the fields odi-oss fills for that kind of rule; the VLAN ids and
   the GEM ports are made up. */
{
  const { parseServices, servicesCard } = await import(join(root, 'web', 'services.js'));
  const { buildLanes, laneWords, restWords } = await import(join(root, 'web', 'lanes.js'));
  const row = (id, o) => 'service ' + Object.entries({
    id, state: 'live', dir: 3, kind: 'forward', uni_mask: 1, rule_gen: 7, us_gem: '?', ds_gem: '?',
    tcont_me: o.dir !== 2 && o.us_gem ? 32769 : '?', outer_action: 'pass', inner_action: 'pass',
    wan_outer: 'none', wan_inner: 'none', pon_outer: 'none', pon_inner: 'none', vlan_me: '?', gem_ctp_me: '?', ...o,
  }).map(([k, v]) => k + '=' + v).join(' ');
  const answer = (rows, sum = '') => rows.map((o, i) => row(i, o)).join('\n')
    + `\nsummary live=${rows.length} pending=0 dry_run=0 rebuild_pending=0 refused=0${sum}\n`;
  const lanes = (rows, ctx) => buildLanes(parseServices(answer(rows)).rows, ctx);
  const say = (rows, ctx = {}) => {
    const l = lanes(rows, ctx);
    return l.map((x) => {
      const w = laneWords(x, l, ctx.values);
      return [w.title, w.does.map((d) => d.join(' ')).join('; '), w.router, [w.source, ...w.notes].filter(Boolean).join(' ')].join(' | ');
    });
  };
  const is = (got, re, what) => {
    const good = got.length === re.length && re.every((x, i) => x.test(got[i]));
    ok(good, 'lanes: ' + what);
    if (!good) console.log(got);
  };
  const both = (up, down) => [{ dir: 1, us_gem: 700, ...up }, { dir: 2, ds_gem: 700, ...up, us_gem: '?', ...down }];
  const pass = (vid, gem, o) => ({ rule_gen: 4, us_gem: gem, ds_gem: gem, wan_outer: '?', pon_outer: '?', wan_inner: vid, pon_inner: vid, ...o });
  const add = { rule_gen: 5, us_gem: 700, ds_gem: 700, inner_action: 'push', pon_inner: 1001 };
  const manual = { VLAN_CFG_TYPE: '1', VLAN_MANU_MODE: '1', VLAN_MANU_TAG_VID: '1001' };

  /* The one line of the Status tab: right, or not there. */
  {
    const { routerSay } = await import(join(root, 'web', 'lanes.js'));
    const at = (rows, values = {}, sum = '') => routerSay(parseServices(answer(rows, sum)), values);
    const same = (rows, want, what, values, sum) => { const got = at(rows, values, sum); ok(got === want, 'router line: ' + what + ': ' + (got || '(none)')); };
    same([add], 'set no VLAN, the stick adds the tag.', 'a tag the stick adds', manual);
    same([{ rule_gen: 7, us_gem: 700, ds_gem: 700 }], 'set no VLAN.', 'untagged on both sides');
    same([pass(12, 700)], 'set VLAN 12.', 'one service passed as is');
    same([pass(12, 700), { ...pass(12, 701), dir: 1 }], 'set VLAN 12.', 'one VLAN on two GEM ports is one answer');
    same(both({ inner_action: 'rewrite', wan_inner: 35, pon_inner: 1001 }), 'set VLAN 35.', 'a VLAN the stick replaces');
    same([{ rule_gen: 7, us_gem: 700, ds_gem: 700, wan_outer: 20, wan_inner: 10, pon_outer: 20, pon_inner: 10 }], 'set two VLAN tags (QinQ), VLAN 20 outside VLAN 10.', 'two tags');
    same([pass(12, 700), pass(13, 701)], 'set the VLAN your ISP gave you for the internet. This line has services on VLAN 12 and VLAN 13.', 'two services');
    same([add, pass(12, 701), pass(13, 702)], 'set the VLAN your ISP gave you for the internet. This line has services on VLAN 12 and VLAN 13. If your ISP gave you VLAN 1001 or none, set no VLAN: the stick adds the tag.',
      'never the VLAN of the fibre for a service whose tag the stick adds', manual);
    const turned = (wan, pon, gem) => both({ us_gem: gem, ds_gem: gem, inner_action: 'rewrite', wan_inner: wan, pon_inner: pon });
    same([...turned(35, 1001, 700), pass(12, 701)], 'set the VLAN your ISP gave you for the internet. This line has services on VLAN 12. If your ISP gave you VLAN 1001, set VLAN 35.', 'nor for one whose VLAN it replaces');
    same([...turned(35, 1001, 700), ...turned(36, 1002, 701)], 'it depends on the VLAN your ISP gave you for the internet. If your ISP gave you VLAN 1001, set VLAN 35. If your ISP gave you VLAN 1002, set VLAN 36.', 'all of them replaced');
    same([{ rule_gen: 7, us_gem: 700, ds_gem: 700 }, pass(12, 701)], 'set the VLAN your ISP gave you for the internet. This line has services on VLAN 12. If your ISP gave you none, set none.', 'one untagged on both sides');
    same([1, 2, 3, 4].flatMap((n) => turned(30 + n, 100 + n, 700 + n)), '', 'too many to tell one by one');
    same([10, 11, 12, 13, 14].map((v) => pass(v, 700 + v)), 'set the VLAN your ISP gave you for the internet. This line has services on 5 VLANs.', 'many are counted');
    same([pass(12, 700), { dir: 2, ds_gem: 701, wan_inner: 14, pon_inner: 14 }], 'set VLAN 12.', 'multicast beside it asks for nothing');
    same([{ dir: 2, ds_gem: 701, wan_inner: 14, pon_inner: 14 }], '', 'multicast alone');
    same([], '', 'no service');
    same([{ rule_gen: 0, us_gem: 700, ds_gem: 700, wan_outer: '?', wan_inner: '?', pon_outer: '?', pon_inner: '?' }], '', 'everything passes, no VLAN named');
    same([pass(12, 700), { us_gem: 701, ds_gem: 701, rule_gen: 2, wan_outer: 'none', wan_inner: 'tagged', pon_outer: 'none', pon_inner: 'tagged' }], '', 'any other VLAN passes too');
    same([{ ...pass(12, 700), dir: 1 }], '', 'no way back');
    same([pass(12, 700), { us_gem: 701, ds_gem: 701, wan_inner: '?', pon_inner: 13 }], '', 'a rule this page cannot read');
    same([{ ...pass(12, 700), state: 'dry_run' }], '', 'a rule that is not in the switch');
    same([pass(12, 700), { kind: 'drop', dir: 1, wan_outer: '?', wan_inner: 12, pon_outer: '?', pon_inner: '?' }], '', 'a VLAN the stick drops some frames of');
    same([add, both({ inner_action: 'rewrite', wan_inner: 35, pon_inner: 1001 })[0]], '', 'two ways to one VLAN of the fibre');
    for (const k of ['refused=1', 'refused=?', 'pending=1', 'dry_run=1', 'rebuild_pending=1']) same([pass(12, 700)], '', k, {}, ' ' + k);
    ok(routerSay(null, {}) === '' && routerSay(parseServices('error'), {}) === '', 'router line: nothing from an answer that is not the list');
  }

  is(say([add], { values: manual }),
     [/^VLAN 1001 on the fibre \| adds VLAN 1001 toward the operator; removes VLAN 1001 toward the router \| Set no VLAN on the router: .*adds VLAN 1001\. \| The tag is your setting/],
     'a manual tag is added up, removed down, and called the setting of the user');
  is(say([add], { values: { VLAN_CFG_TYPE: '0', VLAN_MANU_TAG_VID: '0' } }), [/The tag comes from the OLT/], 'the same rule without that setting is from the OLT');
  is(say([add], { values: { ...manual, VLAN_CFG_TYPE: '0' } }), [/adds VLAN 1001\. \| $/], 'and when the settings do not settle it, neither is said');
  is(say([pass(1001, 700), pass(1002, 701), pass(1003, 702)]),
     [1001, 1002, 1003].map((v) => new RegExp(`^VLAN ${v} on the fibre \\| passes as is both ways \\| Set VLAN ${v} on the router; the stick passes it unchanged`)),
     'router tags: a lane a VLAN, passed as is');
  is(say(both({ inner_action: 'rewrite', wan_inner: 35, pon_inner: 1001 })),
     [/replaces VLAN 35 with VLAN 1001 toward the operator; replaces VLAN 1001 with VLAN 35 toward the router \| Set VLAN 35 on the router/],
     'class 171 retag: the two directions are one lane');
  /* Two tags on the fibre: coming down the switch compares the outer one, and
     the list says `tagged` for the inner one. */
  const sc = (vid) => ({ dir: 1, us_gem: 700, outer_action: 'push', wan_inner: vid, pon_outer: 1001, pon_inner: vid });
  const scDown = { dir: 2, ds_gem: 700, outer_action: 'pop', wan_inner: 'tagged', pon_outer: 1001, pon_inner: 'tagged' };
  is(say([sc(100), scDown]),
     [/^VLAN 1001 outside VLAN 100 on the fibre \| adds VLAN 1001 toward the operator; removes VLAN 1001 toward the router \| Set VLAN 100 on the router; the stick adds VLAN 1001 around it\. \| .*compares only the outer tag, VLAN 1001: (?!.*toward the operator only)/],
     'class 171 S+C: a tag around the one of the router, and the way back is of the same lane');
  is(say([sc(100), sc(200), scDown]), [100, 200].map((v) => new RegExp(`^VLAN 1001 outside VLAN ${v} .*; removes VLAN 1001 toward the router \\| Set VLAN ${v} on the router; [^|]*\\| Coming down`)),
     'one way back serves every inner VLAN');
  is(say([{ dir: 1, us_gem: 657, outer_action: 'push', inner_action: 'push', pon_outer: 4001, pon_inner: 10 },
          { dir: 2, ds_gem: 657, outer_action: 'pop', inner_action: 'pop', pon_outer: 4001, pon_inner: 'tagged' }], { values: { VLAN_CFG_TYPE: '1' } }),
     [/^VLAN 4001 outside VLAN 10 on the fibre \| adds VLAN 4001 and VLAN 10 toward the operator; removes VLAN 4001 and VLAN 10 toward the router \| Set no VLAN on the router: [^|]*adds VLAN 4001 and VLAN 10\. \| Coming down/],
     'VLAN_MANU_OUTER_VID with the stick adding both tags is one lane, both ways');
  is(say([sc(100), { ...scDown, pon_outer: 1002 }]), [/toward the operator only/, /^VLAN 1002 outside any VLAN .*Only what comes down/], 'a way back of another outer VLAN is not its own');
  const around = [{ dir: 1, us_gem: 657, outer_action: 'push', wan_inner: 'tagged', pon_outer: 4000, pon_inner: 'tagged' },
                  { dir: 2, ds_gem: 657, outer_action: 'pop', wan_inner: 'tagged', pon_outer: 4000, pon_inner: 'tagged' }];
  is(say([...around, { rule_gen: 1, us_gem: 657, ds_gem: 657 }], { values: { VLAN_CFG_TYPE: '1' } }),
     [/^VLAN 4000 outside any VLAN on the fibre \| adds VLAN 4000 toward the operator; removes VLAN 4000 toward the router \| Set on the router the VLAN your ISP expects, which the rule does not name; the stick adds VLAN 4000 around it\. \| $/,
      /^Untagged on the fibre \| passes as is both ways/], 'VLAN_MANU_OUTER_VID around the tag of the router: its VLAN matters, though the rule takes any');
  ok(!/does not reach/.test(restWords(lanes(around))) && /has to tag/.test(restWords(lanes(around))), 'lanes: and no VLAN of the router is said to be left out');
  is([restWords(lanes([{ dir: 1, us_gem: 700, inner_action: 'push', pon_inner: 2 }]))],
     [/^Leave the router without a VLAN: what it sends on a VLAN does not reach your ISP\.$/], 'every lane takes untagged frames: the router is told to set no VLAN');
  is([restWords(lanes([pass(1001, 700)]))], [/has to tag what it sends\. Any other VLAN set on the router does not reach your ISP\.$/], 'a lane with a VLAN of the router: any other one is lost');
  is(say(both({ wan_outer: 1001, wan_inner: 100, pon_outer: 1001, pon_inner: 100 })), [/Set two tags on the router \(QinQ\), VLAN 1001 outside VLAN 100/], 'two tags the router has to send');
  is(say([{ dir: 1, us_gem: 700, inner_action: 'push', pon_inner: 1001 }, { dir: 1, us_gem: 700, inner_action: 'rewrite', wan_inner: 0, pon_inner: 1001 }]),
     [/^VLAN 1001 .*Frames tagged VLAN 0 .* go the same way.*toward the operator only/], 'untagged and priority-tagged frames with one result are one lane');
  is(say([pass(1001, 700), { kind: 'drop', rule_gen: 8, dir: 1, wan_inner: 50, pon_inner: '?', inner_action: '?', outer_action: '?' },
          { kind: 'drop', rule_gen: 8, dir: 2, wan_inner: '?', pon_inner: 60, inner_action: '?', outer_action: '?' }]),
     [/^VLAN 1001/, /^VLAN 50, dropped \| drops it from the router \| Do not use VLAN 50 .*does not say whether this is for one priority only/, /^VLAN 60, dropped \| drops it from the fibre \| Nothing to set/],
     'discards come last, each with its side');
  is(say([{ rule_gen: 0, us_gem: 700, ds_gem: 700, wan_outer: '?', wan_inner: '?', pon_outer: '?', pon_inner: '?' }]), [/^Everything, on any VLAN .*do not name the VLAN/], 'a rule that passes everything names no VLAN');
  is(say([{ rule_gen: 2, us_gem: 700, ds_gem: 700, wan_outer: '?', wan_inner: 'tagged', pon_outer: '?', pon_inner: 'tagged' }]), [/^Any VLAN /], 'nor does one for every tagged frame');
  const p3 = (gem) => ({ rule_gen: 3, us_gem: gem, ds_gem: gem, wan_outer: '?', wan_inner: 'tagged', pon_outer: '?', pon_inner: 'tagged' });
  is(say([p3(700)]), [/^Any VLAN .*Only frames of some priorities/], 'a rule for one priority does not pass as one for all');
  is(say([0, 1, 2, 3, 4, 5, 6, 7].map((p) => p3(700 + p)), { pri: new Set('01234567') }), [/^Any VLAN (?!.*some priorities).*priority of a frame picks/], 'and eight of them do');
  is(say([{ rule_gen: 1, us_gem: 700, ds_gem: 700 }]), [/^Untagged on the fibre \| passes as is both ways \| Set no VLAN on the router/], 'untagged as is');

  const split = [pass(1001, 700), pass(1001, 701, { dir: 1, ds_gem: '?' })];
  is(say(split, { pri: new Set(['0', '1']) }), [/The priority of a frame picks its GEM port/], 'several GEM ports of one VLAN are one lane, split by priority');
  is(say(split, { pri: new Set(['1']) }), [/does not say how a frame picks/], 'the split is not called one by priority when a rule compares none');
  is(say([pass(1001, 700, { tcont_me: '?' })]), [/no upload queue \(T-CONT\) for GEM port 700/], 'a service with no upload queue is called out');

  is(say([...split, pass(1001, 702, { rule_gen: 7, dir: 2, us_gem: '?' })], { pri: new Set(['0', '1']) }), [/^VLAN 1001 on the fibre \| passes as is both ways/],
     'the way back alone, on a GEM port that takes no priority of the VLAN, is of the same lane');

  const mc = (o) => ({ dir: 2, ds_gem: 4094, ...o });
  const ctx = { mcast: new Set(['4094']) };
  is(say([mc({ pon_inner: 1900, wan_inner: 1900 }), pass(1001, 700)], ctx), [/^VLAN 1001/, /^Multicast \| passes as is toward the router \| Receive multicast on VLAN 1900/], 'multicast has a lane of its own, downstream only');
  is(say([mc({ pon_inner: 1900, inner_action: 'pop' })], ctx), [/^Multicast \| removes VLAN 1900 toward the router \| .*reaches the router untagged/], 'multicast whose tag comes off');
  is(say([{ ...add, us_gem: 657, ds_gem: 657, pon_inner: 10 }, mc({ rule_gen: 5, pon_inner: 0, wan_inner: 0 })], { ...ctx, values: { ...manual, VLAN_MANU_TAG_VID: '10' } }),
     [/^VLAN 10 on the fibre .*Set no VLAN on the router: .*your setting/, /^Multicast \| passes as is toward the router \| This multicast .*tag of VLAN 0, .*no VLAN to set/], 'multicast on VLAN 0 is no VLAN to receive it on');
  is(say([mc({ pon_inner: 0, wan_inner: 0 })]), [/the router gets it with a tag of VLAN 0\./], 'nor is it one for what only comes down');
  is(say([pass(0, 700)]), [/There is no VLAN to set: .*tag of VLAN 0; the stick passes it unchanged/], 'nor for what the router sends');
  is(say([mc({ pon_inner: 1900, wan_inner: 1900 })]), [/^VLAN 1900 on the fibre .*Only what comes down/], 'a GEM port the MIB was not read for is not called multicast');

  const eapol = [...both({ inner_action: 'push', pon_inner: 1001 }, { inner_action: 'pop' }), ...both({}), { dir: 2, ds_gem: 700, pon_inner: 0, inner_action: 'pop' }];
  is(say(eapol, { values: { VLAN_EAPOL_UNTAGGED: '1' } }), [/^VLAN 1001 .*802\.1X sign-in frames keep no tag/], 'the rules of VLAN_EAPOL_UNTAGGED are a note on the service');
  is(say(eapol), [/^VLAN 1001 .*Another lane takes some of the same frames/, /^Untagged .*Another lane takes/, /^VLAN 0 /], 'without the setting they stay lanes, and the overlap is said');

  for (const [o, what] of [[{ wan_inner: '?' }, 'a VLAN omcid does not know'], [{ state: 'pending' }, 'a pending rule'], [{ rule_gen: 0, inner_action: '?' }, 'an unknown action'],
                           [{ wan_inner: '4096' }, 'a VLAN out of range'], [{ dir: 9 }, 'an unknown direction'], [{ kind: 'mirror' }, 'an unknown kind']])
    is(say([{ ...pass(1001, 700), ...o }]), [/^A rule this page cannot read/], what + ' is not given a meaning');

  /* The card, and what it reads. */
  const KEEP = { ...S.VALUES }, FWK = S.FW;
  S.VALUES = { VLAN_CFG_TYPE: '0' };
  S.FW = { mgmt_vlan: true };
  const card = (rows, c = {}, sum = '') => textOf(servicesCard({ ok: true, raw: answer(rows, sum) }, { state: 'O5', ...c }));
  const evil = card([{ ...pass(1001, 700), wan_inner: '<b>x</b>' }]);
  ok(/cannot read/.test(evil) && /wan_inner=<b>x<\/b>/.test(evil), 'lanes: what cannot be read is shown as omcid printed it, as text');
  ok(/router has to tag what it sends/.test(card([pass(1001, 700)])) && !/router has to tag/.test(card([add]))
     && !/router has to tag/.test(card([pass(1001, 700), { ...pass(1002, 701), wan_inner: '?' }])),
     'lanes: untagged frames are said to go nowhere only when every rule was read and none takes them');
  const which = /rules do not say which one carries the internet/;
  ok(which.test(card([add, { rule_gen: 2, us_gem: 700, ds_gem: 700, wan_outer: '?', wan_inner: 'tagged', pon_outer: '?', pon_inner: 'tagged' }]))
     && which.test(card([pass(1001, 700), { rule_gen: 1, us_gem: 700, ds_gem: 700 }])) && !which.test(card([add])) && !which.test(card([add, mc({ pon_inner: 1900 })])),
     'lanes: with several to choose from, the card says that each speaks for itself');
  const q = both({ outer_action: 'push', wan_inner: 100, pon_outer: 1001, pon_inner: 100 });
  ok(/TPID 0x88a8.*unless the stick last started with/.test(card(q)) && !/TPID/.test(card([add])), 'lanes: an outer tag says its TPID');
  S.VALUES.SVLAN_TPID_8100 = '1';
  ok(/TPID 0x8100, because.*after the last restart.*0x88a8/.test(card(q)), 'lanes: and SVLAN_TPID_8100 changes it');
  S.VALUES.MGMT_VLAN = '1001';
  ok(/VLAN 1001 is set as the management VLAN.*does not go to the operator/.test(card([add])), 'lanes: the management VLAN is named');
  S.FW.mgmt_vlan_clash = 1001;
  ok(/suspended, because the OLT uses/.test(card([add])), 'lanes: and said to be suspended when a service has it');
  delete S.VALUES.MGMT_VLAN;

  ok(/Not registered \(O3\)/.test(card([], { state: 'O3' })) && /not registered now \(O3\).*from before/.test(card([add], { state: 'O3' })),
     'lanes: not in O5, with and without rules left');
  ok(/registered, and the OLT has set up nothing/.test(card([])) && !/is registered/.test(card([], { state: null })), 'lanes: O5 and no service, claimed only when the state was read');
  const busy = textOf(servicesCard({ ok: false, raw: '', error: 'omcicli timed out' }));
  ok(/Could not read.*timed out\. This says nothing about the line/.test(busy) && /press Read again/.test(busy) && !/firmware does not/.test(busy), 'lanes: an omcid that does not answer is not an old firmware');
  ok(/Not reported by this firmware/.test(textOf(servicesCard({ ok: true, raw: 'unknown command: services\n' }))), 'lanes: nor the other way round');
  /* What an omcid older than the verb prints; omcicli then exits 1. */
  ok(/Not reported by this firmware/.test(textOf(servicesCard({ ok: false, error: 'omcicli refused the request',
    raw: 'no such command: services\n% command failed, status 1\n' }))), 'lanes: an omcid without the verb is an old firmware, not one to read again');
  const cutRaw = answer([pass(1001, 700), pass(1002, 701)]);
  const cut = textOf(servicesCard({ ok: true, truncated: true, raw: cutRaw.slice(0, cutRaw.lastIndexOf('pon_inner=1002') + 13) }, { state: 'O5' }));
  ok(/VLAN 1001 on the fibre/.test(cut) && !/VLAN 100\b|VLAN 1002/.test(cut) && /at its end are missing/.test(cut) && !/router has to tag/.test(cut),
     'lanes: a cut answer draws its whole rules, drops the cut one and says so');

  /* What is asked for: the rules, the state, and more only when a rule needs it. */
  const KEPT = { ...OMCI };
  const read = async (rows) => {
    OMCI.services = answer(rows);
    OMCI_ASKED.length = 0;
    await renderServices(true);
    return textOf(doc.querySelector('#services-cards').children[0]);
  };
  OMCI.state = 'onu state  : O5\n';
  OMCI[281] = 'McastGemIwTp\n=================================\nEntityID: 0x0005\nGemCtpPtr: 0x0007\n=================================\n';
  OMCI[268] = 'GemPortCtp\n=================================\nEntityID: 0x0007\nPortID: 4094\n=================================\n';
  OMCI.conn = [0, 1].map((i) => `SERVID ${i}: Used: 1, (DIR=1, USFID=0, DSFID=0, SERVID=${i}, UNIMASK=1)\n    rule_gen 4  stagMode 1  ctagMode 24  tag_count 1  out_tag (pri 8, vid 1001)\n`).join('');
  await read([pass(1001, 700)]);
  ok(OMCI_ASKED.join() === 'services,state,268,7,131,84,171,47,262', 'lanes: one plain service costs the list and the state, and ME 268 is read once');
  ok(/Multicast/.test(await read([mc({ pon_inner: 1900, wan_inner: 1900 })])) && OMCI_ASKED.join() === 'services,state,281,268,7,131,84,171,47,262',
     'lanes: multicast is proven from ME 281 and 268, and 268 is read once');
  ok(/priority of a frame picks/.test(await read(split)) && OMCI_ASKED.join().startsWith('services,state,268,dump,7'), 'lanes: a split is proven from the rule dump');
  {
    const find = (n, cls) => (n.classList && n.classList.contains(cls) ? [n] : (n.children || []).flatMap((c) => find(c, cls)));
    await read([pass(1001, 700)]);
    const [lane] = find(doc.querySelector('#services-cards'), 'lane');
    ok(elementsOf(lane).map((c) => c.tagName === 'h4' ? 'title' : c.className).join().startsWith('title,lane-say,lane-path'),
       'lanes: what to set on the router comes before the drawing');
  }
  ok(/\.lane-path \+ \.lane-more \{ margin-top: 10px; \}/.test(readFileSync(join(root, 'web', 'style.css'), 'utf8')),
     'lanes: a note right under the drawing keeps its distance');
  {
    /* The places that send the reader to a table name it as the page does. */
    const drop = { ...pass(1001, 700), kind: 'drop', dir: '1', us_gem: '?', ds_gem: '?' };
    const [, card, name] = /see (VLAN translation), under (.+), below\./.exec(await read([drop])) || [];
    ok(card && textOf(tables).includes(card)
       && readFileSync(join(root, 'web', 'index.html'), 'utf8').includes('<summary>' + name + ', table by table</summary>'),
       'lanes: a note that points at a table names the fold and the table');
  }
  OMCI.conn = OMCI.conn.replace(/ctagMode 24/g, 'ctagMode 8');
  ok(/does not say how a frame picks/.test(await read(split)), 'lanes: and not claimed when the dump shows no priority compared');

  /* The rates: totals per GEM port from /api/flows, subtracted in the page. */
  {
    const { laneTick } = await import(join(root, 'web', 'services.js'));
    const realNow = performance.now;
    let t = 1e6, up = 500, asked = 0;
    performance.now = () => t;
    const get = globalThis.fetch;
    let flows = null;            /* [dir, index, GEM port, total] */
    globalThis.fetch = async (p) => {
      if (p !== '/api/flows') return get(p);
      asked++;
      if (!flows) throw new Error('no answer');
      return { ok: true, status: 200, json: async () => ({ ok: true, flows: flows === 'none' ? undefined : flows.map((f) => f.map(String)), uptime: String(Math.floor(up)) }) };
    };
    const laneCard = () => doc.querySelector('#services-cards').children[0];
    const find = (n, cls) => (n.children || []).flatMap((c) => [...(c.classList && c.classList.contains(cls) ? [c] : []), ...find(c, cls)]);
    const rates = () => find(laneCard(), 'lane-rate').map(textOf);
    const later = async (secs, f, upBy = secs) => { t += secs * 1000; up += upBy; flows = f; await laneTick(); return rates().join(' / '); };
    const open = async (rows, f) => { t += 1e6; up += 1000; flows = f; await read(rows); return rates().join(' / '); };
    const one = (d, u) => [['ds', 2, 700, d], ['us', 1, 700, u]];
    const wait = 'Download measuring Upload measuring';

    ok(await open([pass(1001, 700)], 'none') === '' && !/Download|average/.test(textOf(laneCard())), 'rates: a firmware without the file leaves the lanes as they were');
    const before = asked;
    ok(await later(10, one(1, 1)) === '' && asked === before, 'rates: and is not asked again');
    ok(await open([pass(1001, 700)], null) === '', 'rates: nor does a failed read add anything');

    ok(await open([pass(1001, 700)], one(1000, 500)) === wait && /average over about ten seconds/.test(textOf(laneCard())), 'rates: the first read gives no figure, and the line is there');
    ok(await later(2, one(5000, 600)) === wait, 'rates: two seconds are too short for a once a second count');
    ok(await later(8, one(12001000, 20500)) === 'Download 9.60 Mbit/s Upload 16.0 kbit/s', 'rates: ten seconds after the first read, bits a second each way');
    const box = find(laneCard(), 'lane-rate')[0].children[0].children[1];
    ok(await later(20, one(32001000, 20500)) === 'Download 8.00 Mbit/s Upload 0 bit/s', 'rates: an uneven interval is divided by its length');
    ok(find(laneCard(), 'lane-rate')[0].children[0].children[1] === box, 'rates: and only the text of the figure changes');
    ok(await later(10, one(32000999, 30500)) === wait, 'rates: a total that went back drops the figures both ways');
    ok(await later(10, one(33000999, 40500)) === 'Download 800 kbit/s Upload 8.00 kbit/s', 'rates: the next read measures from there');
    ok(await later(10, one(43000999, 50500), -400) === wait, 'rates: a restart is seen by the uptime, whatever the totals say');
    await later(10, one(44000999, 60500));
    ok(await later(10, one(94000999, 160500), 3600) === wait, 'rates: so is a clock of the page that stood still');
    await later(10, one(95000999, 170500));
    ok(await later(31, one(195000999, 270500)) === wait, 'rates: a gap over 30 s is not now');
    await later(10, one(195000999, 270500));
    ok(await later(10, [['ds', 3, 700, 200000999], ['us', 1, 700, 280500]]) === wait, 'rates: a GEM port on another flow was set up again');
    ok(await later(10, [['ds', 3, 700, 200000999], ['us', 1, 700, 280500], ['us', 4, 701, 0]]) === wait, 'rates: and so is the line when a flow is added');
    ok(await later(10, [['us', 1, 700, 280500], ['us', 4, 701, 0]]) === 'Download \u2014 Upload measuring', 'rates: a GEM port the driver does not have shows a dash');
    ok(await later(10, null) === 'Download \u2014 Upload \u2014', 'rates: no answer takes the figures off');
    await later(10, one('18446744073709541615', '9007199254740993'));
    ok(await later(10, one('18446744073709551615', '9007199254741003')) === 'Download 8.00 kbit/s Upload 8 bit/s', 'rates: totals over 2^53 are subtracted whole');
    await later(10, [['ds', 2, 700, 'x'], ['us', 1, 700, 1]]);
    ok(rates()[0] === 'Download \u2014 Upload \u2014', 'rates: an answer that cannot be read is none');

    /* Only while somebody can see them. */
    await later(10, one(1000, 1000));
    await later(10, one(11000, 11000));
    const n = asked;
    doc.hidden = true;
    ok(await later(10, one(21000, 21000)) === wait && asked === n, 'rates: a hidden tab asks nothing, and keeps no old figure');
    doc.hidden = false;
    box.offsetParent = null;   /* a line of before: not the one that counts */
    const cur = find(laneCard(), 'lane-rate')[0].children[0].children[1];
    cur.offsetParent = null;
    await later(10, one(31000, 31000));
    ok(asked === n, 'rates: nor does another view');
    cur.offsetParent = laneCard();
    for (const k of ['REBOOTING', 'BUNDLING']) { S[k] = true; await later(1, one(31000, 31000)); S[k] = false; }
    ok(asked === n, 'rates: nor while the stick restarts or builds the diagnostics');
    ok(await later(120, one(41000, 41000)) === wait && asked === n + 1, 'rates: coming back after two minutes starts over');

    /* confd busy with something long: one request waits, not one a tick. */
    {
      const plain = globalThis.fetch, clock = globalThis.setTimeout;
      const waits = [];
      let answer;
      await later(10, one(51000, 51000));
      globalThis.setTimeout = (f, ms) => { waits.push(ms); return clock(f, ms); };
      globalThis.fetch = (p) => { asked++; return new Promise((go) => { answer = () => plain(p).then(go); }); };
      const m = asked;
      flows = one(61000, 61000);
      t += 10000; up += 10;
      const late = laneTick();
      ok(rates()[0] === 'Download 8.00 kbit/s Upload 8.00 kbit/s', 'rates: a read on its way leaves the figure');
      t += 10000; up += 10;
      await laneTick();
      ok(asked === m + 1 && rates()[0] === wait && waits.join() === '60000', 'rates: still no answer at the next tick: no second request, and no old figure');
      answer();
      await late;
      globalThis.setTimeout = clock;
      globalThis.fetch = plain;
      ok(rates()[0] === 'Download 4.00 kbit/s Upload 4.00 kbit/s', 'rates: a late answer is divided by its own interval');
    }

    /* Which figure is whose. */
    const own = await open([pass(1001, 700), pass(1002, 701)], one(0, 0));
    ok(!/shared/.test(own), 'rates: a lane with a GEM port of its own shares nothing');
    ok(/^(Download measuring Upload measuringThese numbers are for all traffic on the GEM port, shared with 2 other lanes\.( \/ )?){3}$/.test(
      await open([pass(1001, 700), pass(1002, 700), pass(1003, 700)], one(0, 0))), 'rates: VLANs on one GEM port have one number, and say so');
    ok(/^Download measuring Upload measuringThe download number is for all traffic on the GEM port, shared with another lane\.$/.test(
      await open([pass(1001, 700), { kind: 'drop', rule_gen: 8, dir: 2, ds_gem: 700, wan_inner: '?', pon_inner: 60, inner_action: '?', outer_action: '?' }], one(0, 0))),
       'rates: what a dropped VLAN brings down is counted on the port too, and a drop has no figure');
    ok(/^Download \u2014 Upload measuringThe upload number is for all/.test(
      await open([pass(1001, 700, { ds_gem: 702 }), pass(1002, 700, { ds_gem: 703 })], one(0, 0))), 'rates: a port shared one way only');
    ok(/shared with another lane/.test(await open([pass(1001, 700), { ...pass(1002, 700), wan_inner: '?' }], one(0, 0))), 'rates: a rule that cannot be read shares the port too');
    ok(await open([pass(1001, 700, { state: 'dry-run' })], one(0, 0)) === '', 'rates: a rule that is not in the switch has none');
    ok(await open([pass(1001, 700, { dir: 1, ds_gem: '?' })], one(0, 0)) === 'Upload measuring', 'rates: one way only, one figure');
    const two = [['ds', 2, 700, 0], ['ds', 3, 701, 0], ['us', 1, 700, 0], ['us', 2, 701, 0]];
    await open([pass(1001, 700), pass(1001, 701)], two);
    ok(await later(10, two.map((f, i) => [...f.slice(0, 3), 10000 * (i + 1)])) === 'Download 24.0 kbit/s Upload 56.0 kbit/s', 'rates: a lane on two GEM ports adds them up');
    const mcast = await open([mc({ pon_inner: 1900, wan_inner: 1900 }), mc({ dir: 3, us_gem: 4094, pon_inner: 1901, wan_inner: 1901 })], [['ds', 9, 4094, 0]]);
    ok(/Download measuring/.test(mcast) && !/Upload/.test(mcast), 'rates: multicast only goes down');
    globalThis.fetch = get;
    performance.now = realNow;
    delete doc.hidden;
  }

  /* The upload limit of the OLT. SYNTHETIC, in the shape omcid prints any class
     without a stock one (cli_row() in odi-oss src/omci/respond/show.c). */
  const hex = (n, w) => n.toString(16).padStart(w, '0');
  const ctp = (id, gem, td, dir = 3) => `268 GemPortCtp ${id}\n    PortID                   ${hex(gem, 4)}\n    Direction                ${hex(dir, 2)}\n    UsTraffDescPtr           ${hex(td, 4)}\n`;
  const td = (id, pir, cir = 0) => `280 TrafficDescriptor ${id}\n    CIR                      ${hex(cir, 8)}\n    PIR                      ${hex(pir, 8)}\n    MeterType                00\n`;
  const limit = async (gems, tds, rows = [pass(1001, 700)], v = {}) => {
    OMCI[268] = gems.join('') + gems.length + ' rows\n';
    OMCI[280] = Array.isArray(tds) ? tds.join('') + tds.length + ' rows\n' : tds;
    S.VALUES = { VLAN_CFG_TYPE: '0', ...v };
    return read(rows);
  };
  const L = /Upload limit set by the OLT/;
  const l1 = await limit([ctp(1, 700, 5)], [td(5, 25000000, 1000)]);
  ok(/Upload limit set by the OLT: 200 Mbit\/s on GEM port 700\.[^]*The stick does not apply the upload limit, only the OLT can: OMCI_GEM_US_RATE is off/.test(l1) && !/kbit/.test(l1),
     'limit: the peak rate of the descriptor in Mbit/s, not applied by the stick by default');
  ok(OMCI_ASKED.join() === 'services,state,268,280,7,131,84,171,47,262', 'limit: ME 280 is one more read, ME 268 none');
  ok(!L.test(await limit([ctp(1, 700, 0)], [td(5, 25000000)])) && !OMCI_ASKED.includes('280'), 'limit: a GEM port that names none costs no read');
  ok(/The stick applies the upload limit too: OMCI_GEM_US_RATE is on/.test(await limit([ctp(1, 700, 5)], [td(5, 25000000)], undefined, { OMCI_GEM_US_RATE: '1' })), 'limit: applied by the stick with OMCI_GEM_US_RATE on');
  const low = await limit([ctp(1, 700, 5)], [td(5, 1337500)]);
  ok(/: 10\.7 Mbit\/s \(or 1338 Mbit\/s, if it wrote kbit\/s\) on GEM port 700\./.test(low) && /Some OLTs write kbit\/s .*the large one is probably meant\./.test(low) && !/turn it off/.test(low), 'limit: a very small one may be in kbit/s');
  ok(/turn it off/.test(await limit([ctp(1, 700, 5)], [td(5, 1337500)], undefined, { OMCI_GEM_US_RATE: '1' })), 'limit: and one the stick applies then slows the upload');
  ok(!/kbit/.test(await limit([ctp(1, 700, 5)], [td(5, 2500000)])) && /kbit/.test(await limit([ctp(1, 700, 5)], [td(5, 2499999)])), 'limit: small is under 20 Mbit/s');
  ok(!/kbit/.test(await limit([ctp(1, 700, 5), ctp(2, 701, 6)], [td(5, 25000000), td(6, 125000)], [pass(1001, 700), pass(1002, 701)], { OMCI_GEM_US_RATE: '1' })),
     'limit: a small one beside one that can only be bytes/s is small');
  ok(/: 0\.064 Mbit\/s \(or/.test(await limit([ctp(1, 700, 5)], [td(5, 8000)])), 'limit: one under 1 Mbit/s is not rounded to nothing');
  ok(!L.test(await limit([ctp(1, 700, 5)], [td(5, 0, 1000)])) && !L.test(await limit([ctp(1, 700, 5)], [td(5, 0xffffffff)])) && !L.test(await limit([ctp(1, 700, 5)], [td(6, 25000000)])),
     'limit: none named, one past the fibre, and a descriptor that does not exist say nothing');
  ok(/upload limit for this service, which could not be read/.test(await limit([ctp(1, 700, 5)], { raw: '', ok: false, error: 'omcicli timed out' }))
     && /could not be read/.test(await limit([ctp(1, 700, 5)], { raw: td(6, 1), truncated: true })), 'limit: one that could not be read is said, not left out');
  ok(!L.test(await limit([ctp(1, 700, 0), ctp(2, 700, 5, 2), ctp(3, 701, 5)], [td(5, 25000000)])), 'limit: the port of another service, or for the way down, is not this one');
  ok(/: 200 Mbit\/s on GEM port 700; 400 Mbit\/s on GEM port 701\./.test(await limit([ctp(1, 700, 5), ctp(2, 701, 6)], [td(5, 25000000), td(6, 50000000)], split)), 'limit: two GEM ports with their own');
  ok((await limit([ctp(1, 700, 5)], [td(5, 25000000)], [pass(1001, 700), pass(1002, 700)])).split('200 Mbit/s on GEM port 700.').length === 3
     && /: 200 Mbit\/s on GEM port 700, 701\./.test(await limit([ctp(1, 700, 5), ctp(2, 701, 5)], [td(5, 25000000)], split)), 'limit: the GEM port is named, so one that two lanes share reads as one limit');
  ok(!/OMCI_GEM_US_RATE/.test(await limit([ctp(1, 700, 5)], [td(5, 25000000)], undefined, { VLAN_CFG_TYPE: undefined })), 'limit: who applies it is not said while the settings are not read');
  for (const k of Object.keys(OMCI)) if (!(k in KEPT)) delete OMCI[k];
  Object.assign(OMCI, KEPT);
  S.VALUES = KEEP;
  S.FW = FWK;
}

/* What the OLT asked for. SYNTHETIC, in the shape of cli_state() in odi-oss
   src/omci/respond/show.c; the serial number is made up. */
{
  const { askedCard } = await import(join(root, 'web', 'services.js'));
  const old = (rejected, unknowns = 'me 0  msg 0  no instance 0') => `serial     : TEST0000002A
onu state  : O5
mib sync   : 184
mib resets : olt 1  local 0  olt in last 600 s 0  loop no  (loops 0)
unknowns   : ${unknowns}  (/var/log/omcid-unknown.txt)
rejected   : ${rejected}
reregister : none
`;
  const lines = (pre, read, loid) => `pre-reset  : ${pre}\nolt read   : ${read}\nloid status: ${loid}\n`;
  const NONE = '0';
  const now = (pre = 'none', read = 'get=none upload=none', loid = 'onu_g=none ctc=none', rej = NONE, unk) =>
    old(rej, unk).replace('unknowns ', lines(pre, read, loid) + 'unknowns ');
  const text = (raw) => { const c = askedCard(raw); return c ? textOf(c) : null; };
  const fold = (raw) => { const f = (n) => (n.tagName === 'details' ? n : (n.children || []).map(f).find(Boolean)); return f(askedCard(raw)); };

  ok(text('') === null && text(undefined) === null, 'asked: no answer draws no card');
  ok(text(old(NONE)) === null, 'asked: an older firmware with nothing refused draws no card');
  ok(text(now()) === null, 'asked: nor does a newer one with nothing to say');

  const REJ = '3  not_supported 1  instance_exists 2\n  rejected class=45 op=create mt=4 result=instance_exists count=2\n'
    + '  rejected class=256 op=set mt=8 result=attr_failed attrs=0xc000 count=1\n  rejected class=4242 op=17 mt=17 result=12 count=1';
  const t = text(old(REJ, 'me 1  msg 1  no instance 5'));
  ok(/refused 3 requests of the OLT.*sent 2 kinds of request the stick does not know/.test(t) && /Most of this is harmless/.test(t),
     'asked: refusals and unknown requests are counted, and said to be mostly harmless; requests without an instance were answered');
  ok(/Create MAC bridge service profile \(class 45\)it exists already2/.test(t) && /Change ONU-G \(class 256\)/.test(t)
     && /Message type 17 on class 4242result code 12/.test(t), 'asked: a refusal has the class name, and one this page does not know its number');
  ok(!/MIB reset|LOID|by name|not known|bad/.test(t) && !fold(old(REJ)), 'asked: an older firmware has no word on what it does not report');
  ok(/refused 1 request of the OLT/.test(text(old('1  not_supported 1'))) && !/does not know/.test(text(old('1  not_supported 1'))), 'asked: one request');
  ok(/4 more were refused\. The diagnostics bundle.*omcid-unknown\.txt/.test(text(old('20  not_supported 20\n  4 more in /var/log/omcid-unknown.txt'))), 'asked: the rest of a long list is said');

  const READ = now('op=get class=256 inst=0 result=success gap_s=2', 'get=serial,equipment_id upload=vendor_id,hw_version', 'onu_g=none ctc=success');
  const r = text(READ);
  ok(/refused no request/.test(r) && !/harmless/.test(r) && fold(READ).open === false, 'asked: nothing refused is one quiet line, the rest folded');
  ok(/by name since the last MIB reset: serial, equipment ID\. .*may still be checked/.test(r) && !/hw version|vendor/.test(r),
     'asked: the identity the OLT read by name; the upload has the same items for every OLT');
  ok(/\(2 s before\): Read ONU-G \(class 256\)\. The stick answered it\./.test(r) && /accepted the LOID/.test(r), 'asked: the last request before the reset, and the LOID');
  ok(!/TEST|0000002A/.test(r), 'asked: the serial number in the same answer is not shown');

  const q = text(now('?', 'get=serial,? upload=?'));
  ok(/by name since the last MIB reset: serial, and maybe more \(omcid restarted since\)\./.test(q) && !/The last request|none|LOID/.test(q)
     && text(now('?', 'get=? upload=?')) === null, 'asked: after a restart of omcid, what it does not know is left out, never told as none');
  ok(text(now('none', 'get=none upload=serial,vendor_id')) === null, 'asked: an OLT that only took the upload gives nothing to say');
  ok(/get counters/.test(text(now('none', 'get=get_counters upload=none'))) && !/restarted/.test(text(now('none', 'get=get_counters upload=none'))),
     'asked: an item of a later firmware is named, not taken for a restart');

  const pre = (res, op = 'set', gap = 2) => text(now(`op=${op} class=171 inst=1 result=${res} gap_s=${gap}`));
  ok(/refused it: the stick does not do this/.test(pre('not_supported')) && /answered part of it/.test(pre('partial'))
     && /asked for no answer/.test(pre('none')) && !/The stick answered/.test(pre('none')), 'asked: how the last request ended');
  ok(/Read everything \(MIB upload\)\. /.test(pre('success', 'upload_next')) && /\(5 min before\)/.test(pre('success', 'get', 300)) && /\(24 h before\)/.test(pre('success', 'get', 86400)),
     'asked: a request about everything names no class, and a long gap is in minutes or hours');

  ok(/Restart the stickthe stick does not do this1/.test(text(old('1  not_supported 1\n  rejected class=256 op=25 mt=25 result=not_supported count=1')))
     && /Install a new firmware \(software download\)\. /.test(pre('not_supported', 'mt19')), 'asked: a type omcid prints as a number has its words');

  const LOOP = READ.replace('600 s 0  loop no', '600 s 3  loop yes');
  ok(fold(LOOP).open === true && /keeps starting the set-up again: it may not accept what the stick answers, or the line drops/.test(text(LOOP)),
     'asked: a reset loop opens the last request, and names both causes');
  const WAS = LOOP.replace('600 s 3', '600 s 1');
  ok(fold(WAS).open === false && !/keeps starting/.test(text(WAS)), 'asked: a loop that has stopped, its flag still up, is not told as going on');
  const loid = (g, c) => text(now('none', 'get=none upload=none', `onu_g=${g} ctc=${c}`));
  ok(/LOID is wrong\. Check it in Config, Line/.test(loid('none', 'loid_error')) && /LOID password is wrong/.test(loid('password_error', 'password_error'))
     && loid('password_error', 'password_error').split('password is wrong').length === 2 && /another ONU has the same LOID/.test(loid('none', 'duplicate_loid')),
     'asked: a LOID the OLT did not take, said once');
  ok(/does not know/.test(loid('reserved:9', 'none')) && !/wrong|Check it/.test(loid('reserved:9', 'none')) && /not decided/.test(loid('undetermined', 'none')),
     'asked: another LOID result is not a wrong LOID');

  ok(!/not decided/.test(loid('undetermined', 'success')) && /accepted/.test(loid('undetermined', 'success'))
     && /LOID is wrong/.test(loid('success', 'loid_error')) && !/accepted/.test(loid('success', 'loid_error')), 'asked: two LOID results that differ make one statement');

  /* The whole page: under the lanes, from the state the lanes read anyway. */
  const KEPT = { ...OMCI };
  OMCI.services = 'summary live=0 pending=0 dry_run=0 rebuild_pending=0\n';
  OMCI.state = READ;
  OMCI_ASKED.length = 0;
  await renderServices(true);
  const host = doc.querySelector('#services-cards');
  ok(/What the OLT asked for/.test(textOf(host.children[1])) && host.children.length === 2 && OMCI_ASKED.join() === 'services,state,7,131,84,171,47,262,268',
     'asked: the card is under the lanes and costs no request of its own');
  OMCI.state = { raw: old('12  instance_exists 12').replace(/reregister.*\n/, '') + '  rejected class=45 op=create mt=4 result=instance_exists count=1', truncated: true };
  await renderServices(true);
  ok(/refused 12 requests/.test(textOf(host)) && !/it exists already/.test(textOf(host)), 'asked: a cut answer drops the line it stopped in');
  for (const k of Object.keys(OMCI)) if (!(k in KEPT)) delete OMCI[k];
  Object.assign(OMCI, KEPT);
}

/* The fold of the tables: no read before it is opened, one read for each read of
   the lanes, and it is left as the user left it. */
{
  const KEPT = { ...OMCI };
  const stub = globalThis.fetch;
  const TABLES = '7,131,84,171,47,262';   /* and 268, when the lanes did not just read it */
  let fw = 0, held = null, release = null;
  globalThis.fetch = async (p, o) => {
    if (p === '/api/firmware') fw++;
    const r = await stub(p, o);
    if (held && String(p).includes(held)) {
      held = null;
      await new Promise((go) => { release = go; });
    }
    return r;
  };
  const tick = () => new Promise((r) => setTimeout(r, 0));
  const hold = async (what, start) => {
    release = null;
    held = what;
    const run = start();
    for (let i = 0; i < 50 && !release; i++) await tick();
    return run;
  };
  const open = (on) => { fold.open = on; return fold.ontoggle(); };
  const asked = () => OMCI_ASKED.join();
  const states = () => elementsOf(tables).map(textOf).join(' | ');
  const reset = () => { OMCI_ASKED.length = 0; fw = 0; };
  OMCI.services = 'service id=1 state=live dir=3 kind=forward uni_mask=1 rule_gen=4 us_gem=7 ds_gem=7 tcont_me=1 outer_action=pass inner_action=pass wan_outer=? wan_inner=37 pon_outer=? pon_inner=37\n'
    + 'summary live=1 pending=0 dry_run=0 rebuild_pending=0\n';
  OMCI.state = 'onu state  : O5\n';

  fold.open = false;
  reset();
  await renderServices(true);
  ok(asked() === 'services,state,268' && fw === 0 && !/VLAN translation/.test(states()), 'fold: closed, no table is read');
  await open(false);
  ok(asked() === 'services,state,268' && fw === 0, 'fold: nor by closing it');
  reset();
  /* The OLT added a GEM port since the lanes were read. */
  const gems = OMCI[268];
  OMCI[268] = '268 GemPortCtp 1\n    PortID                   0fa1\n1 rows\n';
  await open(true);
  ok(asked() === TABLES + ',268' && fw === 1 && tables.children.length === 7 && /by GEM port id: 4001/.test(states()),
     'fold: opening reads the tables, the GEM ports as they are now');
  OMCI[268] = gems;
  reset();
  await open(true);
  await open(false);
  await open(true);
  ok(asked() === '' && fw === 0 && tables.children.length === 7, 'fold: closing and opening again reads nothing');

  reset();
  await renderServices(true);
  ok(asked() === 'services,state,268,' + TABLES && fw === 1 && fold.open === true && tables.children.length === 7,
     'fold: Read again with it open reads the tables once more, and leaves it open');
  await open(false);
  reset();
  await renderServices(true);
  ok(asked() === 'services,state,268' && fw === 0 && fold.open === false, 'fold: Read again with it closed reads no table');
  reset();
  await open(true);
  ok(asked() === TABLES + ',268' && tables.children.length === 7 && !/Reading/.test(states()), 'fold: and opening it then reads them for that read');

  /* Opened while the lanes are still being read. */
  fold.open = false;
  reset();
  let run = await hold('cmd=state', () => [renderServices(true)]);
  await open(true);
  ok(asked() === 'services,state' && /^Reading/.test(states()), 'fold: opened before the lanes are drawn, the tables wait for them');
  release();
  await run[0];
  ok(asked() === 'services,state,268,' + TABLES, 'fold: and are read once after them');

  /* Closed, and opened again, during a table read. */
  fold.open = false;
  await renderServices(true);
  reset();
  run = await hold('me=84', () => [open(true)]);
  await open(false);
  await open(true);
  await open(false);
  release();
  await run[0];
  ok(asked() === TABLES + ',268' && !/Reading/.test(states()), 'fold: closed during the read, it ends, once');

  /* Another tab, and back, during a table read. */
  fold.open = true;
  reset();
  run = await hold('me=84', () => [renderServices(true)]);
  await renderServices();
  release();
  await run[0];
  ok(asked() === 'services,state,268,' + TABLES && !/Reading/.test(states()), 'fold: left and shown again during the read, nothing is read twice');

  /* Read again during a table read: the old run stops. */
  reset();
  run = await hold('me=84', () => [renderServices(true)]);
  const again = renderServices(true);
  await again;
  release();
  await run[0];
  ok(asked() === 'services,state,268,7,131,84,services,state,268,' + TABLES && tables.children.length === 7 && !/Reading/.test(states()),
     'fold: Read again during the read starts over, and the old read stops');

  OMCI[84] = { raw: '', ok: false, error: 'omcicli timed out' };
  fold.open = false;
  await renderServices(true);
  reset();
  await open(true);
  ok(asked() === TABLES + ',268' && /Could not read.*timed out/.test(states()) && /Vendor/.test(states()), 'fold: a failed read is said, and the other tables are read');
  reset();
  await open(false);
  await open(true);
  ok(asked() === '', 'fold: opening again does not retry it by itself');

  globalThis.fetch = stub;
  for (const k of Object.keys(OMCI)) if (!(k in KEPT)) delete OMCI[k];
  Object.assign(OMCI, KEPT);
  fold.open = true;
}

/* T-CONTs the OLT never assigned carry Alloc-ID 255 (G.988 9.2.2), and a
   live ISP1 stick has eleven of them beside five in use. SYNTHETIC, in the
   odi-oss dump shape, with that stick's five Alloc-IDs. */
{
  const rows = [282, 794, 1050, 1306, 538, ...Array(11).fill(255)];
  OMCI[262] = rows.map((a, i) => `262 Tcont ${32768 + i}\n    AllocID                  ${a.toString(16).padStart(4, '0')}\n`).join('')
    + rows.length + ' rows\n';
  await renderServices(true);
  const tc = textOf(doc.querySelector('#services-table-cards'));
  ok(/5 assigned, by allocation id: 282, 794, 1050, 1306, 538/.test(tc), 'only T-CONTs with an Alloc-ID are counted as assigned');
  ok(/11 unassigned/.test(tc) && !/16 provisioned/.test(tc), 'and Alloc-ID 255 is counted as unassigned');
  OMCI[262] = SAVED[262];
}
{
  const { bytes, bitrate } = await import(join(root, 'web', 'dom.js'));
  ok([0, 124, 125, 12500, 124999, 62500000, 311000000].map(bitrate).join() === '0 bit/s,992 bit/s,1.00 kbit/s,100 kbit/s,1000 kbit/s,500 Mbit/s,2488 Mbit/s',
     'bitrate: bytes a second in bits, and never past Mbit/s');
  ok(bytes(123.456789) === '123.46 B' && bytes(12345.678) === '12.3 kB' && bytes(1234.5) === '1.23 kB',
     'a rate never shows more than two decimals');
}

/* --- the kernel log, as odi-oss writes it -------------------------------- */
const oss = doc.createElement('div');
const rOss = renderLogLines('<12>rcS: alive 517.79 s, free 13912 kB\nodi_wdt: alive at 492 s\n<11>rcS: omcid died\n', oss);
ok(oss.children.length === 1 && rOss.hidden === 2, 'heartbeat lines are hidden by default, and counted');
ok(oss.children[0].classList.contains('bad') && !/<\d+>/.test(textOf(oss.children[0])),
   'a <11> userland line is an error, and its facility prefix is stripped');
const oss2 = doc.createElement('div');
renderLogLines('<12>rcS: alive 517.79 s\n', oss2, { heartbeats: true });
ok(oss2.children.length === 1 && oss2.children[0].classList.contains('warn'), 'and shown on request, <12> as a warning');

/* --- the kernel log, from /dev/kmsg, with times ------------------------- */
{
  const { logTime } = await import(join(root, 'web', 'tools.js'));
  /* The column is browser local time, so pin the zone: UTC for the checks
     below, then Sao Paulo (UTC-3 all year since 2019) for the local ones. */
  const TZ0 = process.env.TZ;
  process.env.TZ = 'UTC';
  /* The stick booted at 2026-11-15 07:00:00 UTC; it is 600 s later. */
  const boot = Date.UTC(2026, 10, 15, 7, 0, 0) * 1000;
  const clock = { synced: true, uptime_us: 600e6, now_us: boot + 600e6 };
  ok(logTime(12345678, clock).text === '07:00:12', 'log time: a record is dated now - (uptime - us)');
  ok(logTime(12345678, clock).title === '2026-11-15 07:00:12 UTC, 12.346 s after boot',
     'log time: the tooltip has the UTC time and the time since boot');
  process.env.TZ = 'America/Sao_Paulo';
  ok(logTime(12345678, clock).text === '04:00:12', 'log time: shown in the browser time zone (UTC-3)');
  ok(logTime(12345678, clock).title === '2026-11-15 07:00:12 UTC, 12.346 s after boot',
     'log time: the tooltip stays UTC in another zone');
  /* 01:40 UTC on the 16th is still the 15th, 22:40, in Sao Paulo: the day
     compared with today is the local one, not the UTC one. */
  const edge = { synced: true, uptime_us: 600e6, now_us: Date.UTC(2026, 10, 16, 1, 40, 0) * 1000 };
  ok(logTime(1e6, edge).text === '22:30:01', 'log time: today is the local day, so no date after UTC midnight');
  const nextDay = { synced: true, uptime_us: 7200e6, now_us: Date.UTC(2026, 10, 16, 3, 10, 0) * 1000 };
  ok(logTime(1e6, nextDay).text === '2026-11-15 22:10:01', 'log time: a record from the previous local day carries its date');
  process.env.TZ = 'UTC';
  ok(logTime(12345678, { ...clock, synced: false }).text === '12.346',
     'log time: before NTP has set the clock, seconds since boot');
  const late = { synced: true, uptime_us: 86400e6 + 600e6, now_us: boot + 86400e6 + 600e6 };
  ok(logTime(5e6, late).text === '2026-11-15 07:00:05', 'log time: a record from another day carries its date');
  /* No NTP: the page adds its own clock, read when the answer arrived. */
  const here = { synced: false, uptime_us: 600e6, now_us: 600e6, here_us: boot + 600e6 };
  ok(logTime(12345678, here).text === '07:00:12',
     'log time: without NTP a record is dated by the clock of this computer');
  ok(logTime(12345678, here).title === '2026-11-15 07:00:12 UTC by the clock of this computer, 12.346 s after boot',
     'log time: and the tooltip says so');
  ok(logTime(12345678, { ...clock, here_us: boot + 3600e6 }).text === '07:00:12',
     'log time: a stick set by NTP keeps its own clock');
  ok(logTime(12345678, { synced: false, here_us: boot + 600e6 }).text === '12.346',
     'log time: without the stick uptime, seconds since boot');
  ok(logTime(null, clock) === null, 'log time: a continuation row has none');
  ok(logTime(5e6, { synced: true }).text === '5.000', 'log time: no clocks in the answer, seconds since boot');

  const box = doc.createElement('div');
  const lines = [
    { p: 4, us: 1000000, msg: 'create ani vlan for mbcast fail, ret = 65672\n[WARNING] Return Error (0x10088)' },
    { p: 12, us: 2000000, msg: 'rcS: alive 517.79 s' },
    { p: 6, us: 3000000, msg: 'eth0: link up' },
  ];
  const r = renderLogLines('ignored when lines are there', box, { lines, clock });
  ok(box.children.length === 3 && r.hidden === 1, 'kmsg records: drawn from lines, heartbeats still hidden');
  ok(box.children[0].classList.contains('timed') && textOf(box.children[0].children[0]) === '07:00:01',
     'kmsg records: each row starts with its time');
  ok(box.children[1].classList.contains('warn') && textOf(box.children[1].children[0]) === '',
     'kmsg records: a newline in a record is a continuation row, with its level and no time');
  ok(!box.children[2].classList.contains('warn'), 'kmsg records: the next record sets its own level');
  const old = doc.createElement('div');
  renderLogLines('<6>eth0: link up\n', old, {});
  ok(!old.children[0].classList.contains('timed'), 'without lines (stock kernel, older confd) no time column');
  if (TZ0 === undefined) delete process.env.TZ; else process.env.TZ = TZ0;
}

/* --- the kernel log search box ------------------------------------------- */
{
  const { renderTools } = await import(join(root, 'web', 'tools.js'));
  const keepFetch = globalThis.fetch;
  const TZ0 = process.env.TZ;
  process.env.TZ = 'UTC';
  const pane = doc.querySelector('#log-out');
  const input = doc.querySelector('#log-filter');
  const count = doc.querySelector('#log-count');
  const said = doc.querySelector('#log-said');
  const beat = doc.querySelector('#log-heartbeat');
  const boot = Date.UTC(2026, 10, 15, 7, 0, 0) * 1000;
  let answer = {
    raw: 'x', truncated: true, synced: true, uptime_us: 600e6, now_us: boot + 600e6,
    lines: [
      { p: 4, us: 1000000, msg: 'create ani vlan fail\n[WARNING] Return Error (0x10088)' },
      { p: 12, us: 2000000, msg: 'rcS: alive 517.79 s, free 13912 kB' },
      { p: 6, us: 3000000, msg: 'eth0: link up <img src=x>' },
    ],
  };
  let fetches = 0;
  globalThis.fetch = async () => { fetches++; return { ok: true, status: 200, json: async () => answer }; };
  const settle = () => new Promise((r) => setTimeout(r, 5));
  const box = () => pane.children.find((n) => n.classList && n.classList.contains('log'));
  const visible = () => box().children.filter((n) => !n.hidden);
  const type = (v) => { input.value = v; if (input.oninput) input.oninput(); };

  beat.checked = false;
  input.value = '';
  renderTools();
  await settle();
  const first = box().children[0];
  const before = fetches;
  type('ETH0');
  ok(visible().length === 1 && /link up/.test(textOf(visible()[0])) && count.textContent === '1 of 3 lines' && !count.hidden,
     'log search: case is ignored, and the count says how many of the lines match');
  ok(visible().length === 1 && fetches === before && box().children[0] === first,
     'log search: typing filters the rows drawn, without reading or redrawing');
  type('return error');
  ok(visible().length === 2 && /create ani/.test(textOf(visible()[0])),
     'log search: a match in a continuation row shows its whole record');
  type('create ani');
  ok(visible().length === 2 && /WARNING/.test(textOf(visible()[1])),
     'log search: a match in the first row brings the continuation rows');
  type('07:00:03');
  ok(visible().length === 1 && /link up/.test(textOf(visible()[0])), 'log search: the time shown is searched');
  type('info');
  ok(visible().length === 1, 'log search: the level shown is searched');
  type('[warning]');
  ok(visible().length === 2, 'log search: plain text, not a pattern');
  type('<img');
  ok(visible().length === 1 && count.textContent === '1 of 3 lines', 'log search: markup in a line is plain text');
  type('nosuchthing');
  ok(box().hidden === true && count.textContent === 'No log line contains \u201cnosuchthing\u201d.'
     && pane.children.some((n) => /Only the newest part/.test(textOf(n)) && !n.hidden),
     'log search: an empty result says so, and the truncated note stays');
  type('13912');
  ok(box().hidden === true && count.textContent === 'No log line shown contains \u201c13912\u201d. '
     + '1 hidden heartbeat line does: tick Show heartbeats to see it.',
     'log search: matches only in hidden heartbeats are mentioned');
  beat.checked = true;
  beat.onchange();
  await settle();
  ok(visible().length === 1 && /13912/.test(textOf(visible()[0])) && count.textContent === '1 of 4 lines',
     'log search: it works with Show heartbeats');
  doc.querySelector('#log-reload').onclick();
  await settle();
  ok(visible().length === 1 && count.textContent === '1 of 4 lines', 'log search: it stays applied after Refresh');
  let prevented = false;
  input.onkeydown?.({ key: 'Escape', target: input, preventDefault: () => { prevented = true; } });
  ok(prevented && input.value === '' && visible().length === 4 && box().hidden === false && count.hidden === true,
     'log search: Escape empties the box');

  /* What a screen reader hears waits for a pause in the typing. */
  type('eth');
  type('eth0');
  const early = said.textContent;
  await new Promise((r) => setTimeout(r, 900));
  ok(early === '' && said.textContent === '1 of 4 lines', 'log search: the count is announced once typing pauses');
  type('');
  ok(said.textContent === '' && /id="log-said" class="vh" role="status"/.test(readFileSync(join(root, 'web', 'index.html'), 'utf8')),
     'log search: the announcement is a polite status region, emptied with the box');

  /* A Refresh before the pause ends: the count of the log being replaced is
     not announced while the new one is read. */
  {
    const stub = globalThis.fetch;
    let done;
    globalThis.fetch = () => new Promise((r) => { done = r; });
    type('eth0');
    doc.querySelector('#log-reload').onclick();
    await new Promise((r) => setTimeout(r, 900));
    ok(said.textContent === '', 'log search: nothing is announced for a log that is being read again');
    done({ ok: true, status: 200, json: async () => answer });
    await settle();
    await new Promise((r) => setTimeout(r, 900));
    ok(said.textContent === '1 of 4 lines', 'log search: the new count is announced');
    globalThis.fetch = stub;
    type('');
  }

  /* The klogctl text of the stock kernel, or of an older confd. */
  beat.checked = false;
  answer = { raw: '<4>create ani vlan fail\n[WARNING] Return Error\n<6>eth0: link up\n' };
  type('return');
  doc.querySelector('#log-reload').onclick();
  await settle();
  ok(visible().length === 2 && count.textContent === '2 of 3 lines',
     'log search: raw text keeps the continuation lines with their record');
  type('link up');
  ok(visible().length === 1, 'log search: and a later prefixed line is a record of its own');

  /* No log on screen, no count. */
  answer = { raw: '' };
  doc.querySelector('#log-reload').onclick();
  await settle();
  ok(count.hidden === true && said.textContent === '', 'log search: an empty buffer has no count');

  /* Two reads in flight, a second Refresh before the first answer: the first
     one draws the log, then the second fails. Nothing is left to count. */
  {
    const stub = globalThis.fetch;
    const pending = [];
    globalThis.fetch = () => new Promise((done) => pending.push(done));
    const reply = (body) => ({ ok: true, status: 200, json: async () => body });
    type('');
    doc.querySelector('#log-reload').onclick();
    doc.querySelector('#log-reload').onclick();
    pending[0](reply({ raw: '<6>eth0: link up\n' }));
    await settle();
    type('eth0');
    pending[1](reply({ error: 'the kernel would not hand over its log buffer' }));
    await settle();
    ok(count.hidden === true, 'log search: a failed read that follows a good one takes its count away');
    type('eth');
    ok(count.hidden === true, 'log search: and typing does not count a log that is no longer shown');
    globalThis.fetch = stub;
  }

  /* The stick has no NTP: the drawn log, its note and the search use the
     clock of this computer. */
  {
    const keepNow = Date.now;
    Date.now = () => (boot + 600e6) / 1000;
    answer = { raw: 'x', synced: false, uptime_us: 600e6, now_us: 600e6,
      lines: [{ p: 6, us: 3000000, msg: 'eth0: link up' }] };
    type('');
    doc.querySelector('#log-reload').onclick();
    await settle();
    Date.now = keepNow;
    ok(textOf(box().children[0].children[0]) === '07:00:03', 'log without NTP: rows show a clock time');
    ok(pane.children.some((n) => /come from the clock of this computer/.test(textOf(n))
       && /bundle and syslog are not changed/.test(textOf(n))), 'log without NTP: the page says whose clock it is');
    type('07:00:03');
    ok(visible().length === 1, 'log without NTP: the search finds the time shown');
  }

  type('');
  globalThis.fetch = keepFetch;
  if (TZ0 === undefined) delete process.env.TZ; else process.env.TZ = TZ0;
}

/* --- what each firmware slot holds ---------------------------------------- */
const { slotKind } = await import(join(root, 'web', 'firmware.js'));
const fwStock = { slots: { 0: { kernel: 'Linux Kernel Image 6.18', built: 1759028976 },
                           1: { kernel: 'Linux Kernel Image', built: 1663932999 } } };
ok(slotKind(fwStock, '0').kind === 'odi', 'an odi-oss kernel header is recognised');
ok(slotKind(fwStock, '1').kind === 'stock' && slotKind(fwStock, '1').when === '2022-09-23',
   'the stock kernel header is recognised, with its build date');
ok(slotKind({ slots: { 1: {} } }, '1').kind === 'unknown', 'an unreadable slot is unknown, not assumed');

/* --- the trial-boot banner ------------------------------------------------ */
{
  const { renderTrial } = await import(join(root, 'web', 'firmware.js'));
  const st = await import(join(root, 'web', 'state.js'));
  const keepFW = st.S.FW;
  const bar = doc.querySelector('#trialbanner');
  st.S.FW = { env: { sw_active: '0', sw_commit: '1', sw_version1: 'V1.0-220923' }, fallback: {},
              slots: { 1: { kernel: 'Linux Kernel Image', built: 1663932999 } } };
  renderTrial();
  ok(bar.hidden === false, 'a trial boot raises the banner');
  const what = doc.querySelector('#trial-what').textContent;
  ok(/This image \(partition 0\) is not committed\. The next reboot returns to partition 1\./.test(what),
     'and says where the next reboot goes');
  ok(!/stock|holds/.test(what), 'without claiming what the other slot holds');
  ok(doc.querySelector('#trial-commit').hidden === false, 'with the Commit action');
  st.S.FW = { env: { sw_active: '0', sw_commit: '0' }, fallback: { sw_commit: '1' }, slots: {} };
  renderTrial();
  ok(bar.hidden === false && /fallback copy still names partition 1/.test(doc.querySelector('#trial-what').textContent),
     'a fallback copy naming another slot is a trial too');
  st.S.FW = { env: { sw_active: '0', sw_commit: '0' }, fallback: { sw_commit: '0' } };
  renderTrial();
  ok(bar.hidden === true, 'and a committed image with both copies agreeing has no banner');
  st.S.FW = { env: {} };
  renderTrial();
  ok(bar.hidden === true, 'an unreadable environment is not reported as a trial');
  /* The development files, next to the Commit action. */
  const dev = doc.querySelector('#trial-dev');
  const trialDev = (extra) => ({ env: { sw_active: '0', sw_commit: '1' }, fallback: {}, slots: {}, ...extra });
  st.S.FW = trialDev({});
  renderTrial();
  ok(dev.children.length === 0, 'no development file, no note beside Commit');
  st.S.FW = trialDev({ dev_confirm_arp: '192.168.1.2' });
  renderTrial();
  ok(/confirm-arp is set \(address 192\.168\.1\.2\): every boot of a committed slot needs an ARP reply from 192\.168\.1\.2, or it resets\. Remove \/etc\/config\/confirm-arp before committing\./
       .test(textOf(dev)) && dev.children[0].classList.contains('warn'),
     'confirm-arp with an address is a warning that names the address and the file');
  ok(doc.querySelector('#trial-commit').hidden === false && !/force/i.test(textOf(dev)),
     'Commit stays offered (the stick decides) and no force is offered');
  st.S.FW = trialDev({ dev_confirm_arp: '' });
  renderTrial();
  ok(/confirm-arp is present but has no address, so it has no effect\./.test(textOf(dev)),
     'confirm-arp without an address says it has no effect');
  st.S.FW = trialDev({ dev_breadcrumbs: true });
  renderTrial();
  ok(/breadcrumbs\.on is present: temporary debug logging/.test(textOf(dev)) && !dev.children[0].classList.contains('warn'),
     'breadcrumbs.on is a quiet note, not a warning');
  /* Half committed: fwu.sh refuses every write until both copies agree, and
     nv commit is what makes them agree, so the banner offers it here too. */
  st.S.FW = { env: { sw_active: '0', sw_commit: '0' }, fallback: { sw_commit: '1' }, dev_confirm_arp: '10.0.0.1' };
  renderTrial();
  ok(doc.querySelector('#trial-commit').hidden === false,
     'a half commit offers Commit too, so both copies can be made to agree');
  ok(/confirm-arp is set/.test(textOf(dev)), 'with the development note beside it');
  st.S.FW = keepFW;
}

/* --- the host-link banner and the Host port control ------------------------- */
{
  const { bannerText, trialLeft, renderHostlink, renderBanner, wireHostlink, safeModeNow, safeModeDefaultLogin, passwordSavedText } = await import(join(root, 'web', 'hostlink.js'));
  const keep = API['/api/hostlink'];
  const st = (o) => ({ setting: 'on', running: 'on', phase: 'steady', fallback: '0', ...o });

  let b = bannerText({ supported: true, state: st({}), safemode: null });
  ok(!b.show, 'host link: no banner in the default state');
  b = bannerText({ supported: true, state: st({ setting: 'off', running: 'off' }), safemode: null });
  ok(!b.show, 'host link: no banner while off runs as set');
  b = bannerText({ supported: true, state: st({ setting: 'off', running: 'on', fallback: '1' }), safemode: null });
  ok(b.show && !b.safe && !b.ack && /did not come up/.test(b.fallback) && !/\n/.test(b.fallback),
     'host link: the boot fallback raises its own bar, one short line, nothing to acknowledge');
  b = bannerText({ supported: true, state: st({}), safemode_now: null,
                  safemode: { short_boots: '5', cleared: 'none', build: 'v1.5.0' } });
  ok(b.show && b.ack && !b.fallback && /safe-mode boot happened \(build v1\.5\.0, after 5 short power cycles\)/.test(b.safe)
     && !/host port setting/.test(b.safe),
     'safe mode: a past safe-mode boot says the build and the count, with an acknowledgement');
  b = bannerText({ supported: true, state: st({}), safemode_now: { short_boots: '3', cleared: 'HOST_AUTONEG' },
                  safemode: { short_boots: '3', cleared: 'HOST_AUTONEG' } });
  ok(b.show && b.ack && /^Safe mode\./.test(b.safe) && /PON\) is off/.test(b.safe)
     && /default passwords/.test(b.safe) && /this boot only/.test(b.safe) && /host port setting/.test(b.safe)
     && b.safe.length < 220,
     'safe mode: this boot, one short line: PON off, default passwords for this boot only, what it cleared');
  b = bannerText({ supported: true, state: st({}), safemode_now: { short_boots: '5' }, safemode: null });
  ok(b.show && !b.ack && /Safe mode\./.test(b.safe) && /next boot is a normal boot/.test(b.safe),
     'safe mode: acknowledged during the boot, the bar stays without the button and says the next boot is normal');
  b = bannerText({ supported: false, state: {}, safemode_now: { short_boots: '5' }, safemode: {} });
  ok(b.show, 'safe mode: shown even on an image without host-autoneg.sh');
  /* The login and the timed exit, per cause, as odi-oss writes the flag. */
  {
    const wd = { cause: 'watchdog', short_boots: '0', wdt_resets: '3', cleared: 'none', prev: 'wdt_userland',
                 login: 'stored', root_password: 'stored', exit_at: '1800', exit: 'timed' };
    b = bannerText({ supported: true, state: st({}), safemode_now: wd, safemode: wd, uptime: '200' });
    ok(/^Safe mode\./.test(b.safe) && /entered by itself after repeated resets/.test(b.safe) && /PON\) is off/.test(b.safe)
       && /saved password and SSH keys still apply/.test(b.safe) && !/default password/.test(b.safe),
       'safe mode: after watchdog resets the bar says the stick entered it by itself and the saved login applies, not the default');
    ok(b.ack && /It reboots after 30 minutes unless acknowledged\./.test(b.safe) && !/normal boot/.test(b.safe),
       'safe mode: a timed safe mode says when it reboots, promises no kind of next boot, and offers Acknowledge');
    b = bannerText({ supported: true, state: st({}), safemode_now: { ...wd, exit: 'held' }, safemode: null, uptime: '200' });
    ok(!b.ack && /Acknowledged: it stays up until you reboot\.$/.test(b.safe) && !/unless acknowledged/.test(b.safe)
       && !/normal boot/.test(b.safe),
       'safe mode: acknowledged, the bar says it stays up and has no button');
    b = bannerText({ supported: true, state: st({}), safemode_now: { ...wd, exit: 'exiting' }, safemode: wd, uptime: '1801' });
    ok(/it is rebooting now/.test(b.safe) && !/unless acknowledged/.test(b.safe) && !b.ack,
       'safe mode: once the timed exit has begun the bar says the stick is rebooting, and offers no Acknowledge (safe-mode.sh refuses it then)');
    b = bannerText({ supported: true, state: st({}), safemode_now: { ...wd, cause: 'later' }, safemode: wd, uptime: '200' });
    ok(/^Safe mode\. A recovery boot: the fibre/.test(b.safe) && !/undefined/.test(b.safe),
       'safe mode: a cause this page does not know is left out of the bar');
    b = bannerText({ supported: true, state: st({}), safemode_now: { ...wd, exit: 'failed' }, safemode: null, uptime: '1900' });
    ok(!b.ack && !/Acknowledged|reboots|rebooting/.test(b.safe),
       'safe mode: a timed exit whose reboot failed claims neither a reboot nor an acknowledgement');
    const cf = { cause: 'config', short_boots: '0', wdt_resets: '0', cleared: 'none', prev: 'wdt_userland',
                 login: 'stored', root_password: 'stored', exit_at: '1800', exit: 'timed' };
    b = bannerText({ supported: true, state: st({}), safemode_now: cf, safemode: null, uptime: '200' });
    ok(b.ack && /settings partition cannot be used/.test(b.safe) && /saved password/.test(b.safe)
       && !/Acknowledged/.test(b.safe),
       'safe mode: a dead config partition has no record, and still offers Acknowledge while the exit is due');
    b = bannerText({ supported: true, state: st({}), safemode_now: { ...cf, prev: 'power', login: 'default', root_password: 'default' },
                     safemode: null, uptime: '200' });
    ok(/default passwords work for this boot only/.test(b.safe) && /settings partition/.test(b.safe),
       'safe mode: a dead config partition after a power cycle says the default passwords work');
    const sb = { cause: 'short_boots', short_boots: '5', wdt_resets: '0', cleared: 'none', prev: 'power',
                 login: 'default', root_password: 'default', exit_at: '1800', exit: 'timed' };
    b = bannerText({ supported: true, state: st({}), safemode_now: sb, safemode: sb, uptime: '200' });
    ok(/A recovery boot: the fibre/.test(b.safe) && /default passwords work for this boot only/.test(b.safe)
       && /reboots after 30 minutes unless acknowledged/.test(b.safe) && b.ack && b.safe.length < 240,
       'safe mode: after short power cycles the default passwords, the exit time, one line');
    b = bannerText({ supported: true, state: st({}), safemode_now: { ...sb, exit_at: 'soon' }, safemode: sb });
    ok(/It reboots by itself unless acknowledged\./.test(b.safe),
       'safe mode: an exit time that is not a number is left out, the exit is still said');
    b = bannerText({ supported: true, state: st({}), safemode_now: { ...sb, root_password: 'failed' }, safemode: sb });
    ok(/this page accepts the default password for this boot only; root over SSH does not/.test(b.safe)
       && !/default passwords work/.test(b.safe),
       'safe mode: root_password=failed is said apart: the page on the default, root over SSH not');
    /* A flag with CR LF line ends: confd drops the CR, and so does the page. */
    const crlf = { cause: 'config\r', login: 'stored\r', root_password: 'stored\r', exit_at: '1800\r', exit: 'timed\r' };
    b = bannerText({ supported: true, state: st({}), safemode_now: crlf, safemode: null, uptime: '200' });
    ok(b.ack && /settings partition cannot be used/.test(b.safe) && /saved password/.test(b.safe)
       && /reboots after 30 minutes unless acknowledged/.test(b.safe),
       'safe mode: a config flag with CR LF line ends and no record still offers Acknowledge, and reads as stored');
    ok(passwordSavedText('op', { safemode_now: crlf, safemode: null })[0] === 'Saved to /etc/config/confd.auth.',
       'password: and a saved password applies at once there');
    b = bannerText({ supported: true, state: st({}), safemode_now: { ...sb, login: 'default\r' }, safemode: sb });
    ok(/default passwords work for this boot only/.test(b.safe), 'safe mode: login=default with a CR is the default login');
    for (const v of ['stored2', '', 'defaults', 'Default', 'default x', 'default\r\r']) {
      b = bannerText({ supported: true, state: st({}), safemode_now: { ...sb, login: v }, safemode: sb });
      ok(/saved password and SSH keys still apply/.test(b.safe) && !/default password/.test(b.safe),
         `safe mode: login=${JSON.stringify(v)} is not the default login, as confd reads it`);
    }
    /* confd says what the flag means (safe_login); the page takes its word
       over anything it could read from the flag itself. */
    b = bannerText({ supported: true, state: st({}), safemode_now: { ...sb, login: 'default' }, safemode: sb, safe_login: 'strict' });
    ok(/saved password and SSH keys still apply/.test(b.safe) && !/default password/.test(b.safe),
       'safe mode: safe_login=strict wins over a flag that reads login=default (a damaged flag confd refused)');
    b = bannerText({ supported: true, state: st({}), safemode_now: { ...sb, login: 'default' }, safemode: sb, safe_login: 'stored' });
    ok(/saved password and SSH keys still apply/.test(b.safe),
       'safe mode: safe_login=stored wins too (login=stored beside login=default)');
    {
      /* login=stored with no confd.auth: confd falls back to the default as on
         any boot without a password, and the bar must not say a saved one applies. */
      b = bannerText({ supported: true, state: st({}), safemode_now: { ...wd }, safemode: wd, safe_login: 'stored' }, true);
      ok(/no password is saved, so this page accepts the default password/.test(b.safe)
         && !/saved password and SSH keys still apply/.test(b.safe),
         'safe mode: login=stored with no saved password says the default applies, not a saved one');
      b = bannerText({ supported: true, state: st({}), safemode_now: { ...wd }, safemode: wd, safe_login: 'stored' }, false);
      ok(/saved password and SSH keys still apply/.test(b.safe), 'safe mode: and with one saved, the saved login applies');
      /* Without the argument it is the last /api/firmware answer. */
      const keep = S.FW;
      S.FW = { defaultauth: true };
      b = bannerText({ supported: true, state: st({}), safemode_now: { ...wd }, safemode: wd, safe_login: 'stored' });
      ok(/no password is saved/.test(b.safe), 'safe mode: defaultauth defaults to the one in S.FW');
      S.FW = keep;
    }
    b = bannerText({ supported: true, state: st({}), safemode_now: { cause: 'short_boots' }, safemode: null, safe_login: 'default' });
    ok(/default passwords work for this boot only/.test(b.safe), 'safe mode: safe_login=default is the default login');
    ok(passwordSavedText('op', { safemode_now: { ...sb }, safemode: sb, safe_login: 'strict' })[0] === 'Saved to /etc/config/confd.auth.',
       'password: with safe_login=strict a saved password applies at once');
    b = bannerText({ supported: true, state: st({}), safemode_now: null, safemode: wd });
    ok(b.ack && /safe-mode boot happened \(after 3 watchdog resets in a row\)/.test(b.safe) && !/short power cycles/.test(b.safe),
       'safe mode: a past safe-mode boot after watchdog resets says so, not short power cycles');
  }
  b = bannerText({ supported: true, state: st({ setting: 'off', running: 'on', fallback: '1' }), safemode: {} });
  ok(b.safe && b.fallback && /several short/.test(b.safe), 'host link: a record and a fallback at once, two bars');
  ok(!bannerText({ supported: false, state: st({ fallback: '1', setting: 'off', running: 'on' }), safemode: null }).show,
     'host link: an image without host-autoneg.sh shows no fallback');
  ok(!bannerText(null).show, 'host link: an unreadable answer shows nothing');
  ok(trialLeft({ state: st({ phase: 'trial', trial_deadline: '420' }), uptime: '330' }) === 90,
     'host link: the countdown comes from the stick clock');
  ok(trialLeft({ state: st({}), uptime: '330' }) === null, 'host link: no trial, no countdown');

  {
    /* A password saved from the page: the bar that said none is saved is
       drawn again from the new /api/firmware answer, with no reload. */
    const keepFW = S.FW;
    const wd = { cause: 'watchdog', login: 'stored', root_password: 'stored', exit_at: '1800', exit: 'timed' };
    API['/api/hostlink'] = { supported: true, state: st({}), safemode_now: wd, safemode: wd, safe_login: 'stored',
                             link: '1', uptime: '200' };
    S.FW = { defaultauth: true };
    await renderHostlink();
    ok(/no password is saved/.test(textOf(doc.querySelector('#safe-text'))),
       'safe mode: login=stored and no saved password, the bar says so');
    S.FW = { defaultauth: false };
    renderBanner();
    ok(/saved password and SSH keys still apply/.test(textOf(doc.querySelector('#safe-text')))
       && !/no password is saved/.test(textOf(doc.querySelector('#safe-text'))),
       'safe mode: once a password is saved the bar is drawn again and says the saved one applies');
    const app = readFileSync(join(root, 'web', 'app.js'), 'utf8');
    const once = app.slice(app.indexOf('async function savePasswordOnce'), app.indexOf('async function changePassword'));
    ok(/const done = await changePassword\([\s\S]*if \(!done\) return;[\s\S]*await afterPassword\(\);/.test(once),
       'password: a saved one is followed by the reads, a refused one is not');
    const save = app.slice(app.indexOf('async function afterPassword'));
    ok(/await checkAuth\(\);\s*renderBanner\(\);/.test(save.slice(0, save.indexOf('\n}\n'))),
       'password: a save reads /api/firmware again and then draws the safe-mode bar again');
    ok(/\n\s*try \{\s*await readValues\(\{ timeout: 10000 \}\);\s*renderAll\(\);\s*\} catch \(e\) \{(?:(?!\breturn\b|\bthrow\b)[^}])*\}\s*(\/\*[\s\S]*?\*\/\s*)?await checkAuth\(\);/.test(save.slice(0, save.indexOf('\n}\n'))),
       'password: a save reads the values confd withheld and draws the settings before the gate lifts, and a failed read does not keep the gate');
    S.FW = keepFW;
  }

  API['/api/hostlink'] = { supported: true, state: st({ setting: 'off', running: 'on', fallback: '1' }),
                           safemode_now: null, safemode: { short_boots: '3' }, link: '1', uptime: '40' };
  await renderHostlink();
  const banner = doc.querySelector('#safebanner');
  ok(banner.hidden === false && doc.querySelector('#hostlink-ack').hidden === false,
     'host link: the safe-mode bar renders, with its Acknowledge button');
  ok(textOf(doc.querySelector('#safe-text')).includes('safe-mode boot happened'), 'host link: and its text');
  ok(doc.querySelector('#reseedbanner').hidden === true, 'recreated store: no record, the bar stays down');
  ok(doc.querySelector('#fallbackbanner').hidden === false
     && doc.querySelector('#safebanner').className === doc.querySelector('#trialbanner').className,
     'host link: the bars are the trial-boot band, and the fallback bar shows beside it');
  const html = readFileSync(join(root, 'web', 'index.html'), 'utf8');
  ok(/id="safe-details" href="#system\/access"/.test(html) && /<details[^>]*id="safemode-help"/.test(html),
     'host link: Details points at the safe-mode help on System, Access, which exists');
  ok(!/id="hostlinkbanner"/.test(html), 'host link: the big card is gone');
  ok(doc.querySelector('#safe-password').hidden === true && !safeModeNow(),
     'safe mode: an old record alone offers no new password and is not this boot');
  /* Acknowledge writes a record: one request at a time, the button off until it answers. */
  {
    const keepFetch = globalThis.fetch;
    const btn = doc.querySelector('#hostlink-ack');
    let posts = 0, release;
    const held = new Promise((r) => { release = r; });
    globalThis.fetch = async (path, opts) => {
      if (!(opts && opts.method === 'POST')) return keepFetch(path, opts);
      posts++;
      await held;
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    };
    wireHostlink();
    btn.onclick();
    btn.onclick();
    btn.onclick();
    ok(btn.disabled === true && posts === 1, 'safe mode: Acknowledge clicked three times sends one request, and is off meanwhile');
    release();
    for (let i = 0; i < 20 && btn.disabled; i++) await new Promise((r) => setTimeout(r, 0));
    ok(btn.disabled === false, 'safe mode: and is on again once it answered');
    globalThis.fetch = async (path, opts) => {
      if (opts && opts.method === 'POST') throw new Error('network');
      return keepFetch(path, opts);
    };
    btn.onclick();
    for (let i = 0; i < 20 && btn.disabled; i++) await new Promise((r) => setTimeout(r, 0));
    ok(btn.disabled === false, 'safe mode: a failed Acknowledge gives the button back');
    globalThis.fetch = keepFetch;
  }
  {
    const keepFetch = globalThis.fetch;
    const rb = doc.querySelector('#reseed-ack');
    let posts = 0, release;
    const held = new Promise((r) => { release = r; });
    globalThis.fetch = async (path, opts) => {
      if (!(opts && opts.method === 'POST')) return keepFetch(path, opts);
      posts++;
      await held;
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    };
    rb.onclick();
    rb.onclick();
    ok(rb.disabled === true && posts === 1, 'recreated store: Acknowledge clicked twice sends one request');
    release();
    for (let i = 0; i < 20 && rb.disabled; i++) await new Promise((r) => setTimeout(r, 0));
    ok(rb.disabled === false, 'recreated store: and is on again once it answered');
    globalThis.fetch = keepFetch;
  }
  API['/api/hostlink'] = { supported: true, state: st({}), safemode_now: { short_boots: '3' },
                           safemode: { short_boots: '3' }, link: '1', uptime: '40' };
  await renderHostlink();
  ok(safeModeNow() && doc.querySelector('#safe-password').hidden === false,
     'safe mode: a safe-mode boot offers Set a new password in its bar');
  API['/api/hostlink'] = { supported: true, state: st({}), safemode_now: {}, safemode: null, link: '1', uptime: '40' };
  await renderHostlink();
  ok(safeModeNow(), 'safe mode: an empty flag is still a safe-mode boot');
  ok(safeModeDefaultLogin() && doc.querySelector('#safe-password').hidden === false,
     'safe mode: a flag with no login line (an older image) is the default login');
  API['/api/hostlink'] = { supported: true, state: st({}), safemode_now: { cause: 'watchdog', login: 'stored', exit: 'timed', exit_at: '1800' },
                           safemode: null, link: '1', uptime: '40' };
  await renderHostlink();
  ok(safeModeNow() && !safeModeDefaultLogin() && doc.querySelector('#safe-password').hidden === true,
     'safe mode: with login=stored the bar offers no new password, the saved one is in force');
  ok(doc.querySelector('#hostlink-ack').hidden === false,
     'safe mode: and Acknowledge is there with no record, to hold the timed exit');
  /* Back to the fallback answer the checks below read. */
  API['/api/hostlink'] = { supported: true, state: st({ setting: 'off', running: 'on', fallback: '1' }),
                           safemode_now: null, safemode: { short_boots: '3' }, link: '1', uptime: '40' };
  await renderHostlink();
  ok(/three times when the host port is set to 2500BASE-X,\s+HiSGMII or SGMII, or to auto-negotiation off/.test(html),
     'safe mode: the help names every setting that lowers the count to three');
  {
    const login = readFileSync(join(root, 'web', 'login.html'), 'utf8');
    const forgot = (login.match(/<details[^>]*id="forgot"[\s\S]*?<\/details>/) || [''])[0];
    ok(/<summary>Forgot your password\?<\/summary>/.test(forgot),
       'sign-in: the page has a Forgot your password? section');
    ok(forgot && !/<(script|form|button|a|input)\b/.test(forgot),
       'sign-in: and it is static: nothing in it sends or writes anything');
    ok(/five/.test(forgot) && /three/.test(forgot) && /2500BASE-X/.test(forgot) && /HiSGMII or SGMII/.test(forgot)
       && /SGMII link mode is kept/.test(forgot.replace(/\s+/g, ' '))
       && /auto-negotiation is off/.test(forgot) && /three times first/.test(forgot),
       'sign-in: it gives both counts, what lowers it to three, and what to do when unsure');
    ok(/within 30 minutes/.test(forgot) && /The power is what opens/.test(forgot) && !/normal boot/.test(forgot),
       'sign-in: it says the safe mode ends by itself and that the power opens the default');
    ok(!/Only the power/.test(forgot) && /three or five short boots in a row with no recorded reason for the last one/.test(forgot.replace(/\s+/g, ' ')),
       'sign-in: and does not claim more: resets that leave no record count like power cycles');
    ok(/three or five short boots in a row, with no recorded reason for the last one/.test(html.replace(/\s+/g, ' ')),
       'safe mode: the help under System, Access carries the same qualification');
    ok(!/boot uses the saved configuration again, with the fibre on/.test(html.replace(/\s+/g, ' '))
       && /unless what led here is still there/.test(html.replace(/\s+/g, ' ')) && /firmware trial is armed/.test(html.replace(/\s+/g, ' ')),
       'safe mode: the help does not promise that the next boot brings the fibre back');
    ok(/refuses every password/.test(forgot) && /wait ten seconds/.test(forgot),
       'sign-in: it says what to do when every password is refused (an unreadable settings partition)');
  }
  {
    const app = readFileSync(join(root, 'web', 'app.js'), 'utf8');
    ok(/function savePassword\(\) \{ return once\('#pw-save', savePasswordOnce\); \}/.test(app)
       && /\$\('#pw-save'\)\.onclick = savePassword;/.test(app),
       'password: Save password goes through once(), one request at a time');
    const { once } = await import(join(root, 'web', 'dom.js'));
    const b = { disabled: false };
    let runs = 0, release;
    const held = new Promise((r) => { release = r; });
    const first = once(b, async () => { runs++; await held; });
    const second = await once(b, async () => { runs++; });
    ok(b.disabled === true && runs === 1 && second === false,
       'once: a second click while the first runs does nothing, and the button is off');
    release();
    await first;
    ok(b.disabled === false, 'once: the button is on again when it settled');
    let threw = false;
    try { await once(b, async () => { throw new Error('network'); }); } catch (e) { threw = true; }
    ok(threw && b.disabled === false, 'once: a failure gives the button back and is not swallowed');
  }
  {
    const fresh = passwordSavedText('op', { safemode_now: null, safemode: null });
    ok(fresh[0] === 'Saved to /etc/config/confd.auth.' && /signs in again as op\./.test(fresh[1]),
       'password: a normal boot says saved, and that other browsers sign in as the new user');
    const sm = passwordSavedText('op', { safemode_now: {}, safemode: { short_boots: '5' } });
    ok(/From the next boot this page answers to op/.test(sm[0]) && /Acknowledge the safe-mode bar, then reboot\./.test(sm[0])
       && /until the reboot signs in again with admin \/ admin/.test(sm[1]) && !/as op/.test(sm[1]),
       'password: on a safe-mode boot the new credential is for the next boot, and others use admin / admin until then');
    const acked = passwordSavedText('op', { safemode_now: {}, safemode: null });
    ok(!/Acknowledge/.test(acked[0]) && /Reboot to use it\./.test(acked[0]),
       'password: once acknowledged it no longer asks for an Acknowledge that is gone');
    const timed = passwordSavedText('op', { safemode_now: { login: 'default', exit: 'timed' }, safemode: null });
    ok(/Acknowledge the safe-mode bar, then reboot\./.test(timed[0]),
       'password: a timed safe mode with no record still asks for the Acknowledge');
    const stored = passwordSavedText('op', { safemode_now: { login: 'stored', exit: 'timed' }, safemode: {} });
    ok(stored[0] === fresh[0] && stored[1] === fresh[1],
       'password: a safe-mode boot that kept the saved login takes the new credential at once, like any boot');
  }
  ok(textOf(doc.querySelector('#hostlink-now')).includes('Host link'), 'host link: status rows render');
  ok(doc.querySelector('#hostlink').hidden === false, 'host link: the Host port block shows on an image that has it');
  ok(doc.querySelector('#hostlink-keep-on').hidden === false,
     'host link: in the fallback the block offers to keep auto-negotiation on');
  ok(doc.querySelector('#hostlink-try').dataset.mode === 'off', 'host link: and to try off again');
  API['/api/hostlink'] = keep;
  await renderHostlink();
  ok(banner.hidden === true && doc.querySelector('#fallbackbanner').hidden === true,
     'host link: the default state takes the bars down again');
  ok(doc.querySelector('#hostlink-keep-on').hidden === true, 'host link: and the keep-on offer');
  API['/api/hostlink'] = { supported: false, state: {}, safemode: null, link: '', uptime: '1' };
  await renderHostlink();
  ok(doc.querySelector('#hostlink').hidden === true, 'host link: no block on an image without host-autoneg.sh');

  /* The recreated-store bar: shown from the record, on an image without the
     Host port block too; Acknowledge posts reseed-ack, a refusal is said in
     the bar, and the bar goes once the record is gone. */
  API['/api/hostlink'] = { supported: false, state: {}, safemode: null,
                           reseed: { files: 'lastgood_hs.xml', build: 'v1.17.0', uptime: '9' }, link: '', uptime: '30' };
  await renderHostlink();
  const rb = doc.querySelector('#reseedbanner');
  ok(rb.hidden === false && rb.className === doc.querySelector('#trialbanner').className,
     'recreated store: the bar renders, the same band as the trial boot');
  ok(/^Settings recreated\. The config store/.test(textOf(doc.querySelector('#reseed-text')))
     && doc.querySelector('#reseed-text').children[0].tagName === 'strong'
     && textOf(doc.querySelector('#reseed-text').children[0]) === 'Settings recreated.',
     'recreated store: one line with a bold head');
  ok(/<a class="button" href="#config\/line">Line settings<\/a>\s*<a class="button" href="#system\/backup">/.test(html)
     && /data-sub="line"/.test(html) && /data-sub="backup"/.test(html),
     'recreated store: the bar has buttons to the Line settings and to Backup & reset, which exist');
  wireHostlink();
  const posted = [];
  const keepFetchR = globalThis.fetch;
  let answer = { ok: false, output: '', error: 'this image has no /etc/scripts/config-reseed.sh' };
  globalThis.fetch = async (path, opts) => {
    if (opts && opts.method === 'POST') { posted.push(String(opts.body)); return { ok: true, json: async () => answer }; }
    return keepFetchR(path, opts);
  };
  await doc.querySelector('#reseed-ack').onclick();
  ok(posted.join() === 'action=reseed-ack', 'recreated store: Acknowledge posts reseed-ack, nothing else');
  ok(rb.hidden === false && /config-reseed\.sh/.test(textOf(doc.querySelector('#reseed-out'))),
     'recreated store: a refused acknowledgement is said in the bar, which stays');
  answer = { ok: true, output: '' };
  API['/api/hostlink'] = { supported: false, state: {}, safemode: null, reseed: null, link: '', uptime: '31' };
  await doc.querySelector('#reseed-ack').onclick();
  globalThis.fetch = keepFetchR;
  ok(rb.hidden === true && textOf(doc.querySelector('#reseed-out')) === '',
     'recreated store: acknowledged, the record is gone and so is the bar');
  API['/api/hostlink'] = keep;

  /* The SerDes mode (odi-oss HOST_SERDES, host-serdes.sh). */
  const sd = (o) => ({ supported: true, state: { setting: 'fiber1g', running: 'fiber1g', phase: 'steady', fallback: '0', ...o } });
  b = bannerText({ supported: true, state: st({}), serdes: sd({}), safemode_now: { short_boots: '3', cleared: 'HOST_SERDES' }, safemode: null });
  ok(/cleared the host port link mode/.test(b.safe) && !/auto-negotiation/.test(b.safe), 'safe mode: cleared=HOST_SERDES says the mode');
  b = bannerText({ supported: true, state: st({}), serdes: sd({}), safemode_now: { short_boots: '3', cleared: 'HOST_AUTONEG,HOST_SERDES' }, safemode: null });
  ok(/cleared the host port settings \(auto-negotiation and link mode\)/.test(b.safe) && b.safe.length < 260,
     'safe mode: cleared=HOST_AUTONEG,HOST_SERDES says both');
  b = bannerText({ supported: true, state: st({}), serdes: sd({}), safemode_now: { short_boots: '5', cleared: 'OMCI_UNI_LOCK' }, safemode: null });
  ok(/turned off "Honour an OLT lock of the Ethernet port"/.test(b.safe) && !/host port/.test(b.safe),
     'safe mode: cleared=OMCI_UNI_LOCK names the OLT lock setting');
  b = bannerText({ supported: true, state: st({}), serdes: sd({}), safemode_now: { short_boots: '3', cleared: 'HOST_AUTONEG,HOST_SERDES,OMCI_UNI_LOCK' }, safemode: null });
  ok(/auto-negotiation and link mode/.test(b.safe) && /OLT lock/.test(b.safe) && b.safe.length < 330,
     'safe mode: all three cleared, all three said');
  for (const c of ['none', 'failed', '']) {
    b = bannerText({ supported: true, state: st({}), safemode_now: { short_boots: '3', cleared: c }, safemode: null });
    ok(!/cleared the host port|turned off/.test(b.safe), `safe mode: cleared=${c || '(empty)'} claims nothing was cleared`);
  }
  /* A config store recreated at boot (config-reseed.sh): its own bar, on any image. */
  b = bannerText({ supported: false, state: {}, safemode: null, reseed: null });
  ok(!b.show && b.reseed === null, 'recreated store: no record, no bar');
  b = bannerText({ supported: false, state: {}, safemode: null,
                   reseed: { files: 'lastgood_hs.xml', build: 'v1.17.0', uptime: '9' } });
  ok(b.show && !b.safe && !b.ack && /^Settings recreated\./.test(b.reseed) && /\(lastgood_hs\.xml\)/.test(b.reseed)
     && /serial number is empty/.test(b.reseed) && /off the fibre \(PON\)/.test(b.reseed)
     && /restore a backup/.test(b.reseed) && b.reseed.length < 240,
     'recreated store: the HS file says the serial is empty and the PON stays down, in one short line');
  b = bannerText({ supported: true, state: st({}), safemode: null, reseed: { files: 'lastgood.xml lastgood_hs.xml' } });
  ok(/\(lastgood\.xml and lastgood_hs\.xml\)/.test(b.reseed) && /serial number is empty/.test(b.reseed),
     'recreated store: both files are named, and the serial still decides the text');
  b = bannerText({ supported: true, state: st({}), safemode: null, reseed: { files: 'lastgood.xml' } });
  ok(/\(lastgood\.xml\)/.test(b.reseed) && /PLOAM password/.test(b.reseed) && !/serial number/.test(b.reseed),
     'recreated store: the CS file alone does not claim the serial is empty');
  b = bannerText({ supported: true, state: st({}), safemode: null, reseed: {} });
  ok(b.show && /^Settings recreated\./.test(b.reseed) && !/lastgood/.test(b.reseed) && /serial number is empty/.test(b.reseed),
     'recreated store: a record that names no file still shows, as the worse case');
  b = bannerText({ supported: true, state: st({}), safemode_now: null, safemode: { short_boots: '3' },
                   reseed: { files: 'lastgood_hs.xml' } });
  ok(b.safe && b.ack && b.reseed, 'recreated store: beside a safe-mode record, two bars');
  b = bannerText({ supported: false, state: {}, serdes: sd({ setting: '2500basex', running: 'fiber1g', fallback: '1' }), safemode: null });
  ok(b.show && !b.safe && /^Host mode fallback\./.test(b.fallback) && /set to 2\.5G/.test(b.fallback) && /Fiber 1G/.test(b.fallback),
     'host mode: the boot fallback of 2.5G raises its bar, even on an image without host-autoneg.sh');
  ok(!bannerText({ supported: true, state: st({}), serdes: sd({ setting: 'fiber1g', running: 'fiber1g', fallback: '1' }), safemode: null }).show,
     'host mode: no fallback bar when the setting is Fiber 1G');
  ok(!bannerText({ supported: true, state: st({}), serdes: { supported: false, state: { setting: '2500basex', running: 'fiber1g', fallback: '1' } },
                   safemode: null }).show, 'host mode: an image without host-serdes.sh shows no fallback');
  ok(trialLeft({ state: st({}), serdes: sd({ phase: 'trial', trial_mode: '2500basex', trial_deadline: '420' }), uptime: '330' }) === 90,
     'host mode: the countdown of a SerDes trial comes from the stick clock');

  API['/api/hostlink'] = { supported: true, state: st({}), serdes: sd({ setting: 'fiber1g', running: '2500basex' }),
                           safemode_now: null, safemode: null, link: '1', uptime: '40' };
  await renderHostlink();
  ok(doc.querySelector('#hostlink-sd').hidden === false, 'host mode: the SerDes control shows on an image that has host-serdes.sh');
  const modes = doc.querySelector('#hostlink-sd-mode').children;
  ok(modes.map((o) => o.value).join() === 'fiber1g,2500basex,hisgmii,sgmii,auto'
     && modes[0].textContent === 'Fiber 1G (1000BASE-X, default, most compatible)'
     && modes[1].textContent === '2.5G (2500BASE-X)' && modes[2].textContent === 'HiSGMII'
     && modes[3].textContent === 'SGMII (1G, no negotiation)' && modes[4].textContent === 'Automatic (experimental)',
     'host mode: the five modes, in plain words');
  const sdHtml = readFileSync(join(root, 'web', 'index.html'), 'utf8').replace(/\s+/g, ' ');
  ok(/unreachable until the trial reverts by itself, after 120 seconds/.test(sdHtml)
     && /2\.5G is for a router port that runs 2\.5G, with auto-negotiation off/.test(sdHtml),
     'host mode: it says what a wrong mode costs and that 2.5G runs with auto-negotiation off');
  ok(doc.querySelector('#hostlink-try').disabled === true && doc.querySelector('#hostlink-an-na').hidden === false
     && /not applicable in 2\.5G/.test(textOf(doc.querySelector('#hostlink-now'))),
     'host mode: in 2.5G the auto-negotiation control says it is not applicable');
  API['/api/hostlink'].status = { autoneg: 'off', link: '1', link_source: 'serdes_sync' };
  API['/api/hostlink'].ok = true;
  await renderHostlink();
  await new Promise((r) => setImmediate(r));
  ok(/Auto-negotiation now.*off \(set by the 2\.5G \(2500BASE-X\) link mode\)/.test(textOf(doc.querySelector('#hostlink-now')))
     && /from the host link sync/.test(textOf(doc.querySelector('#hostlink-now'))),
     'host mode: while the link mode owns the port, the row shows the bit the status reports');
  ok(/Link mode now/.test(textOf(doc.querySelector('#hostlink-now'))), 'host mode: the status rows name the link mode');
  ok(/2\.5G \(2500BASE-X\)/.test(textOf(doc.querySelector('#hostlink-now'))) && !/most compatible/.test(textOf(doc.querySelector('#hostlink-now'))),
     'host mode: the rows say the short mode name, not the select label');
  ok(!/SerDes mode/.test(textOf(doc.querySelector('#hostlink-now'))) && />Link mode</.test(readFileSync(join(root, 'web', 'index.html'), 'utf8')),
     'host mode: the user-facing name is Link mode');
  ok(doc.querySelector('#hostlink-an-fb').hidden === true, 'host mode: no fallback note while the mode runs as stored');
  API['/api/hostlink'] = { supported: true, state: st({}), serdes: sd({ setting: '2500basex', running: 'fiber1g', fallback: '1' }),
                           safemode_now: null, safemode: null, link: '1', uptime: '40' };
  await renderHostlink();
  ok(doc.querySelector('#hostlink-try').disabled === false && doc.querySelector('#hostlink-an-fb').hidden === false
     && /stored link mode is 2\.5G \(2500BASE-X\); this boot runs Fiber 1G after a fallback, so a change here lasts until the next boot/
       .test(doc.querySelector('#hostlink-an-fb').textContent),
     'host mode: after a fallback the auto-negotiation control stays usable and says its change lasts until the next boot');
  API['/api/hostlink'] = { supported: true, state: st({}), serdes: sd({}), safemode_now: null, safemode: null, link: '1', uptime: '40' };
  await renderHostlink();
  ok(doc.querySelector('#hostlink-try').disabled === false && doc.querySelector('#hostlink-an-na').hidden === true,
     'host mode: back in Fiber 1G the auto-negotiation control works again');
  ok(/only for a router port set to SGMII at 1 Gbit\/s/.test(sdHtml)
     && /clears this setting, except SGMII/.test(sdHtml) && /flash set HOST_SERDES fiber1g/.test(sdHtml),
     'host mode: it says when to pick SGMII, that the safe mode keeps it, and how to drop it');
  /* SGMII: forced like the other two, and the bit the image sets there is not negotiation. */
  API['/api/hostlink'] = { supported: true, state: st({}), serdes: sd({ setting: 'sgmii', running: 'sgmii' }), ok: true,
                           status: { autoneg: 'on', link: '1', link_source: 'serdes_sync' },
                           safemode_now: null, safemode: null, link: '1', uptime: '40' };
  await renderHostlink();
  await new Promise((r) => setImmediate(r));
  ok(doc.querySelector('#hostlink-try').disabled === true && doc.querySelector('#hostlink-an-na').hidden === false
     && /Auto-negotiation now.*not applicable in SGMII/.test(textOf(doc.querySelector('#hostlink-now')))
     && /Link mode now.*SGMII/.test(textOf(doc.querySelector('#hostlink-now'))),
     'host mode: in SGMII the auto-negotiation control and row say not applicable');
  b = bannerText({ supported: true, state: st({}), serdes: sd({ setting: 'sgmii', running: 'fiber1g', fallback: '1' }), safemode: null });
  ok(/set to SGMII, but this boot saw no link/.test(b.fallback), 'host mode: the boot fallback of SGMII raises the bar');
  /* Automatic: the row names the mode the search runs, and the
     auto-negotiation control is not offered even in Fiber 1G. */
  API['/api/hostlink'] = { supported: true, state: st({}), serdes: sd({ setting: 'auto', running: 'fiber1g', seek: 'searching', cand: 'fiber1g-forced' }),
                           safemode_now: null, safemode: null, link: '0', uptime: '40' };
  await renderHostlink();
  ok(/Link mode now.*Automatic: searching, trying Fiber 1G with no negotiation/.test(textOf(doc.querySelector('#hostlink-now')))
     && /Stored link mode.*Automatic/.test(textOf(doc.querySelector('#hostlink-now')))
     && doc.querySelector('#hostlink-try').disabled === true,
     'host mode: automatic, searching');
  API['/api/hostlink'] = { supported: true, state: st({}), serdes: sd({ setting: 'auto', running: '2500basex', seek: 'settled', cand: '2500basex' }),
                           safemode_now: null, safemode: null, link: '1', uptime: '40' };
  await renderHostlink();
  ok(/Link mode now.*Automatic: 2\.5G \(2500BASE-X\)/.test(textOf(doc.querySelector('#hostlink-now'))),
     'host mode: automatic, the mode found');
  /* A firmware without the mode answers its usage line: say so, and open no dialog. */
  {
    const keepFetch = globalThis.fetch, keepConfirm = globalThis.confirm;
    globalThis.confirm = () => true;
    const answer = async (mode, output) => {
      const sent = [];
      globalThis.fetch = async (path, opts) => {
        if (!opts || opts.method !== 'POST') return keepFetch(path, opts);
        sent.push(opts.body);
        return { ok: true, status: 200, json: async () => ({ ok: false, output }) };
      };
      doc.querySelector('#hostlink-sd-mode').value = mode;
      await doc.querySelector('#hostlink-sd-try').onclick();
      return { sent, text: textOf(doc.querySelector('#hostlink-sd-out')) };
    };
    const old = 'host-serdes: usage: host-serdes.sh try fiber1g|2500basex|hisgmii [SECONDS]\n';
    let r = await answer('sgmii', old);
    ok(r.sent.join() === 'action=serdes-try&mode=sgmii'
       && /does not support SGMII\. Nothing was changed\. Update the firmware/.test(r.text) && !/usage/.test(r.text),
       'host mode: an older firmware is named as such, not shown as a usage line');
    r = await answer('sgmii', 'host-serdes: a trial of hisgmii is already running');
    ok(/already running/.test(r.text) && !/firmware/.test(r.text), 'host mode: another refusal is shown as the image said it');
    globalThis.fetch = keepFetch;
    globalThis.confirm = keepConfirm;
  }
  API['/api/hostlink'] = { supported: false, state: {}, serdes: sd({}), safemode: null, link: '', uptime: '1' };
  await renderHostlink();
  ok(doc.querySelector('#hostlink').hidden === false && doc.querySelector('#hostlink-an').hidden === true,
     'host mode: an image with only host-serdes.sh shows the SerDes control alone');
  API['/api/hostlink'] = { supported: false, state: {}, safemode: null, link: '', uptime: '1' };
  await renderHostlink();
  ok(doc.querySelector('#hostlink').hidden === true, 'host mode: and neither script, no block');
  API['/api/hostlink'] = keep;
}

/* --- the management address trial ---------------------------------------- */
{
  const na = await import(join(root, 'web', 'netaddr.js'));
  const st = (o) => ({ phase: 'trial', applied: '1', trial_id: '300.7', trial_deadline: '420', prev_ip: '192.168.0.1',
                       old_LAN_ENABLE_IP2: '0', old_LAN_IP_ADDR2: '192.168.100.1',
                       new_LAN_IP_ADDR: '10.1.1.1', new_LAN_ENABLE_IP2: '0', new_LAN_IP_ADDR2: '192.168.100.1', ...o });
  const keep = API['/api/netaddr'];
  /* No real network and no real waiting: a loop left running would hold the process. */
  na.deps.probe = async () => false;
  na.deps.sleep = () => new Promise((r) => setImmediate(r));
  na.deps.navigate = () => {};

  ok(na.NET_KEYS.join() === 'LAN_IP_ADDR,LAN_SUBNET,LAN_ENABLE_IP2,LAN_IP_ADDR2,LAN_SUBNET2,LAN_ROUTES'
     && na.isNetKey('LAN_SUBNET2') && na.isNetKey('LAN_ROUTES') && !na.isNetKey('HOST_AUTONEG') && !na.isNetKey('LAN_SDS_MODE'),
     'address trial: the five address keys and the static routes, and no other');
  ok(na.trialLeft({ state: st({}), uptime: '330' }) === 90, 'address trial: the countdown comes from the stick clock');
  ok(na.trialLeft({ state: st({ phase: 'steady' }), uptime: '330' }) === null, 'address trial: no trial, no countdown');
  ok(na.freshAddrs({ state: st({}) }).join() === '10.1.1.1', 'address trial: the new primary is the address to keep on');
  ok(na.freshAddrs({ state: st({ new_LAN_IP_ADDR: '192.168.0.1' }) }).length === 0,
     'address trial: nothing is new when only the netmask moved');
  ok(na.freshAddrs({ state: st({ new_LAN_IP_ADDR: '192.168.0.1', new_LAN_ENABLE_IP2: '1', new_LAN_IP_ADDR2: '172.20.0.1' }) }).join() === '172.20.0.1',
     'address trial: a new second address is the one to keep on');
  ok(na.freshAddrs({ state: st({ new_LAN_IP_ADDR: '192.168.100.1', old_LAN_ENABLE_IP2: '1' }) }).length === 0,
     'address trial: the old second address as the new primary already answered');
  let v = na.dialogView({ state: st({}), via: '192.168.0.1' });
  ok(!v.canKeep && v.link === 'http://10.1.1.1/' && /already had/.test(v.text) && /Revert works from here/.test(v.text),
     'address trial: on the old address the dialog points at the new one and offers no Keep');
  v = na.dialogView({ state: st({}), via: '10.1.1.1' });
  ok(v.canKeep && v.link === null && /new address \(10\.1\.1\.1\)/.test(v.text),
     'address trial: on the new address Keep is offered');
  v = na.dialogView({ state: st({ new_LAN_IP_ADDR: '192.168.0.1' }), via: '192.168.0.1' });
  ok(v.canKeep && /netmask/.test(v.text), 'address trial: a netmask-only change leaves the decision to the stick');

  /* The static routes ride the same trial: when they are all that changes there is no address to prove. */
  const rt = (o) => st({ new_LAN_IP_ADDR: '192.168.0.1', old_LAN_IP_ADDR: '192.168.0.1', old_LAN_SUBNET: '255.255.255.0',
    new_LAN_SUBNET: '255.255.255.0', old_LAN_ROUTES: '', new_LAN_ROUTES: 'default via 192.168.0.254', ...o });
  ok(na.routesOnly({ state: rt({}) }), 'routes trial: only LAN_ROUTES differs, so it is a routes-only trial');
  ok(!na.routesOnly({ state: rt({ new_LAN_SUBNET: '255.255.0.0' }) }) && !na.routesOnly({ state: rt({ new_LAN_ROUTES: '' }) })
     && !na.routesOnly({ state: st({}) }), 'routes trial: an address change, or no change of the routes, is not routes-only');
  v = na.dialogView({ state: rt({}), via: '192.168.0.1' });
  ok(v.canKeep && v.link === null && /static routes/.test(v.text) && /page stays/.test(v.text),
     'routes trial: the dialog offers Keep on this page, with no new address to open');
  ok(na.redirectTargets({ state: rt({}), via: '192.168.0.1' }).length === 0, 'routes trial: nothing to redirect to');
  ok(v.title === 'Keep the new static routes?', 'routes trial: the title names the routes');
  ok(na.dialogView({ state: st({}), via: '10.1.1.1' }).title === 'Keep the new management address?',
     'address trial: the title is the address one');
  const both = na.dialogView({ state: st({ old_LAN_ROUTES: '', new_LAN_ROUTES: 'default via 10.1.1.9' }), via: '10.1.1.1' });
  ok(both.title === 'Keep the new management address and static routes?' && /static routes were tried with it/.test(both.text),
     'address and routes trial: the title and the text name both');

  const html = readFileSync(join(root, 'web', 'index.html'), 'utf8');
  for (const id of ['netaddr-dialog', 'netaddr-count', 'netaddr-text', 'netaddr-link', 'netaddr-keep', 'netaddr-revert',
                    'netaddr-dialog-out', 'netaddr-follow', 'netaddr-result', 'netaddr-result-text', 'netaddr-result-link', 'netaddr-result-ok']) {
    ok(html.includes(`id="${id}"`), `address trial: index.html has #${id}`);
  }

  API['/api/netaddr'] = { supported: true, state: { phase: 'steady' }, via: '192.168.0.1', peer: '192.168.0.50', uptime: '300' };
  await na.renderNetaddr();
  ok(na.netaddrActive(), 'address trial: an image with the script is active');
  API['/api/netaddr'] = { supported: false, state: {}, via: '192.168.0.1', peer: '', uptime: '300' };
  await na.renderNetaddr();
  ok(!na.netaddrActive(), 'address trial: an image without it, or a safe-mode boot, is not');
  API['/api/netaddr'] = { supported: true, state: st({}), via: '192.168.0.1', peer: '', uptime: '330' };
  await na.renderNetaddr();
  ok(doc.querySelector('#netaddr-dialog').hidden === false && doc.querySelector('#netaddr-keep').disabled === true
     && /Reverting in 90 s/.test(textOf(doc.querySelector('#netaddr-count')))
     && doc.querySelector('#netaddr-link').href === 'http://10.1.1.1/',
     'address trial: a page loaded mid-trial raises the dialog with the countdown and the new address');
  na.stopFollow();

  /* The redirect: where the browser is sent, and how the page finds out the
     new address answers. */
  ok(na.originOf('10.1.1.1', {}) === 'http://10.1.1.1/'
     && na.originOf('10.1.1.1', { protocol: 'https:', port: '8443' }) === 'https://10.1.1.1:8443/',
     'redirect: the scheme and the port the page was loaded with are kept');
  ok(na.redirectTargets({ state: st({}), via: '192.168.0.1' }).join() === 'http://10.1.1.1/',
     'redirect: from the old address the target is the new one');
  ok(na.redirectTargets({ state: st({}), via: '10.1.1.1' }).length === 0,
     'redirect: a page already on the new address goes nowhere');
  ok(na.redirectTargets({ state: st({ new_LAN_IP_ADDR: '192.168.0.1' }), via: '192.168.0.1' }).length === 0,
     'redirect: a netmask-only change has no address to go to');
  ok(na.redirectTargets({ state: st({ new_LAN_ENABLE_IP2: '1', new_LAN_IP_ADDR2: '172.20.0.1' }), via: '192.168.0.1' }).join()
     === 'http://10.1.1.1/,http://172.20.0.1/',
     'redirect: a new second address is a target too, after the primary');
  ok(na.redirectTargets({ state: st({ new_LAN_IP_ADDR: '192.168.0.1', new_LAN_ENABLE_IP2: '1', new_LAN_IP_ADDR2: '172.20.0.1' }), via: '192.168.0.1' }).join()
     === 'http://172.20.0.1/', 'redirect: only the second address changed, only it is a target');
  const seen = [];
  const answers = async (u, o) => { seen.push([u, o]); return {}; };
  const refuses = async () => { throw new TypeError('Failed to fetch'); };
  ok(await na.probeAddr('http://10.1.1.1/', answers, 50) === true
     && seen[0][1].mode === 'no-cors' && seen[0][1].credentials === 'omit' && seen[0][1].cache === 'no-store'
     && /^http:\/\/10\.1\.1\.1\/\?probe=\d+$/.test(seen[0][0]),
     'redirect: the probe is a no-cors fetch with no credentials, which needs no CORS grant');
  ok(await na.probeAddr('http://10.1.1.1/', refuses, 50) === false, 'redirect: an address that does not answer is not found');
  const only = (want) => async (u) => u === want;
  ok(await na.firstAnswering(['http://a/', 'http://b/'], only('http://b/')) === 'http://b/'
     && await na.firstAnswering(['http://a/', 'http://b/'], async () => true) === 'http://a/'
     && await na.firstAnswering(['http://a/'], async () => false) === null,
     'redirect: the first address that answers wins, the primary before the second');
  {
    let round = 0;
    const log = [], went = [];
    const hit = await na.followLoop(['http://10.1.1.1/'], {
      alive: () => true, probe: async () => ++round > 5, sleep: async () => {},
      status: (k) => log.push(k), go: (u) => went.push(u),
    });
    ok(hit === 'http://10.1.1.1/' && went.join() === 'http://10.1.1.1/' && log[0] === 'looking'
       && log.includes('stuck') && log[log.length - 1] === 'found',
       'redirect: it keeps looking, says so when nothing answers, and goes when it does');
    let n = 0;
    const gone = [];
    const none = await na.followLoop(['http://10.1.1.1/'], {
      alive: () => ++n < 4, probe: async () => false, sleep: async () => {}, status: () => {}, go: (u) => gone.push(u),
    });
    ok(none === null && !gone.length, 'redirect: when the trial ends it stops and goes nowhere');
  }
  ok(/password again/.test(na.followText('found', 'http://10.1.1.1/')) && /Revert/.test(na.followText('stuck', ['http://10.1.1.1/'])),
     'redirect: the page says the password is asked again, and what to do when nothing answers');
  {
    const store = new Map();
    globalThis.sessionStorage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v) };
    const h = { state: st({}), via: '192.168.0.1' };
    ok(!na.wasFollowed(h), 'redirect: a new trial has not been followed');
    na.markFollowed(h);
    ok(na.wasFollowed(h) && !na.wasFollowed({ state: st({ trial_id: '900.8' }) }),
       'redirect: followed once per trial, so Back from the new address does not bounce again');
    globalThis.sessionStorage = { getItem: () => { throw new Error('blocked'); }, setItem: () => { throw new Error('blocked'); } };
    ok(na.wasFollowed(h) === false, 'redirect: storage blocked, the page still works');
    store.clear();
    globalThis.sessionStorage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v) };
    const went = [];
    na.deps.navigate = (u) => went.push(u);
    na.deps.sleep = () => new Promise((r) => setImmediate(r));
    na.deps.probe = async () => true;
    API['/api/netaddr'] = { supported: true, state: st({}), via: '192.168.0.1', peer: '', uptime: '330' };
    await na.renderNetaddr();
    for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
    ok(went.join() === 'http://10.1.1.1/' && store.get('odi-netaddr-followed') === '300.7',
       'redirect: a page on the old address, mid-trial, opens the new address once it answers');
    na.stopFollow();
    API['/api/netaddr'] = keep;
    await na.renderNetaddr();
    went.length = 0;
    API['/api/netaddr'] = { supported: true, state: st({}), via: '192.168.0.1', peer: '', uptime: '331' };
    await na.renderNetaddr();
    for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
    ok(!went.length && /does not do it again/.test(textOf(doc.querySelector('#netaddr-follow'))),
       'redirect: coming back to the old page does not redirect again, and says so');
    na.stopFollow();
    store.clear();
    API['/api/netaddr'] = { supported: true, state: st({ new_LAN_IP_ADDR: '192.168.0.1' }), via: '192.168.0.1', peer: '', uptime: '331' };
    await na.renderNetaddr();
    for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
    ok(!went.length, 'redirect: a netmask-only trial opens nothing');
    na.stopFollow();
    na.deps.probe = async () => false;
    API['/api/netaddr'] = { supported: true, state: st({}), via: '192.168.0.1', peer: '', uptime: '331' };
    await na.renderNetaddr();
    for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
    ok(!went.length && /(Looking for the new address|does not answer from this computer yet)/.test(textOf(doc.querySelector('#netaddr-follow'))) && /10\.1\.1\.1/.test(textOf(doc.querySelector('#netaddr-follow'))),
       'redirect: while nothing answers the page stays, says what it is waiting for');
    na.stopFollow();
    na.deps.probe = null; na.deps.sleep = null;
    /* The apply waited for a lock: the image moves the deadline of the same
       trial, and the page still goes to the new address once it answers. */
    let answering = false;
    went.length = 0;
    store.clear();
    na.deps.probe = async () => answering;
    na.deps.sleep = () => new Promise((r) => setImmediate(r));
    API['/api/netaddr'] = { supported: true, state: st({}), via: '192.168.0.1', peer: '', uptime: '331' };
    await na.renderNetaddr();
    for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
    API['/api/netaddr'] = { supported: true, state: st({ trial_deadline: '445' }), via: '192.168.0.1', peer: '', uptime: '355' };
    await na.renderNetaddr();
    for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
    answering = true;
    for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
    ok(went.join() === 'http://10.1.1.1/', 'redirect: a deadline moved by a lock wait does not end the move to the new address');
    na.stopFollow();
    na.deps.probe = null; na.deps.sleep = null;
    delete globalThis.sessionStorage;
  }
  API['/api/netaddr'] = keep;
  await na.renderNetaddr();
}

/* --- the Firmware subtab ------------------------------------------------ */
{
  const { renderFirmware } = await import(join(root, 'web', 'firmware.js'));
  const keep = API['/api/firmware'];
  const fwText = async (fw) => {
    API['/api/firmware'] = fw;
    await renderFirmware();
    return textOf(doc.querySelector('#parts'));
  };
  const trialFW = { env: { sw_active: '1', sw_commit: '0', sw_tryactive: '2' }, fallback: {},
                    slots: {}, build: { image: 'v1.0.8', confd: 'local' }, confd: 'v1.0.8-dirty' };
  let t = await fwText({ ...trialFW, exe: '/bin/confd' });
  ok(!/override/.test(t), 'a local build (confd=local) run from /bin/confd is not called an override');
  ok(!/Try partition/.test(t), 'mid-trial, neither slot offers Try: one is running, the other is what the next boot is anyway');
  ok(/Commit to partition 1/.test(t) && !/Keep/.test(t), 'the running, uncommitted slot offers Commit to partition 1');
  ok(/Committed/.test(t) && !/Kept/.test(t), 'and the committed slot is badged Committed');
  /* An armed trial that has not booted can be taken back, and its slot is
     not offered for a write (the daemon refuses one until it is cancelled). */
  t = await fwText({ env: { sw_active: '0', sw_commit: '0', sw_tryactive: '1' }, fallback: {},
                     slots: { 1: { kernel: 'Linux-6.18.63', built: 1794000000 } }, exe: '/bin/confd' });
  ok(/Trial pending/.test(t) && /Cancel the trial/.test(t) && !/Try partition 1/.test(t),
     'a pending trial offers Cancel instead of Try');
  ok(/Cancel it to write here/.test(t) && !/Write the uploaded image here/.test(t),
     'and its partition is not offered for a write');
  t = await fwText({ env: { sw_active: '0', sw_commit: '0', sw_tryactive: '1' }, fallback: {},
                     slots: {}, exe: '/bin/confd' });
  ok(/Cancel the trial/.test(t), 'a pending trial of a slot whose kernel cannot be read can still be cancelled');
  /* One rule for the card and the command under the upload, the one confd
     applies (writeRefusal): the command goes to the starter past confd. */
  const upload = () => textOf(doc.querySelector('#upload'));
  const offered = /Write the uploaded image here|Upload an image below/;
  t = await fwText({ ...trialFW, exe: '/bin/confd' });
  ok(/This is the committed partition/.test(t) && !offered.test(t) && !/fwu_starter/.test(upload())
     && /no write command now for partition 0/.test(upload()),
     'during a trial the committed partition offers no write, on its card or as a command');
  t = await fwText({ env: { sw_active: '0', sw_commit: '0', sw_tryactive: '2' }, fallback: { sw_commit: '1' },
                     slots: {}, exe: '/bin/confd' });
  ok(/fallback copy of the U-Boot environment still commits to this partition/.test(t) && !offered.test(t)
     && !/fwu_starter/.test(upload()), 'a partition the fallback copy still commits to offers no write either');
  t = await fwText({ env: { sw_active: '0', sw_tryactive: '2' }, fallback: {}, slots: {}, exe: '/bin/confd' });
  ok(/cannot tell which partition is committed/.test(t) && !offered.test(t) && !/fwu_starter/.test(upload()),
     'an unreadable sw_commit offers no write');
  t = await fwText({ env: { sw_commit: '0', sw_tryactive: '2' }, fallback: {}, slots: {}, exe: '/bin/confd' });
  ok(!/fwu_starter/.test(upload()) && /no write command now:/.test(upload()),
     'an unreadable sw_active gives no command, not one for partition 0');
  t = await fwText({ env: { sw_active: '0', sw_commit: '0', sw_tryactive: '2' }, fallback: { sw_commit: '0' },
                     slots: {}, exe: '/bin/confd' });
  ok(offered.test(t) && /fwu_starter\.sh --foreground 1 /.test(upload()),
     'committed, both copies agreeing: partition 1 is offered, on its card and as a command');
  for (const [kernel, flag] of [['Linux Kernel Image', ''], ['Linux-6.18.70', '--foreground ']]) {
    await fwText({ env: { sw_active: '0', sw_commit: '0', sw_tryactive: '2' }, fallback: { sw_commit: '0' },
                   slots: { 0: { kernel, built: 1600000000 } }, exe: '/bin/confd' });
    ok(upload().includes(`/etc/scripts/fwu_starter.sh ${flag}1 /tmp/img.tar`),
       `the write command fits the starter of the running image (${kernel})`);
  }
  t = await fwText({ env: { sw_active: '0', sw_commit: '0', sw_tryactive: '2' }, fallback: {}, fallback_unsure: true,
                     slots: {}, exe: '/bin/confd' });
  ok(/fallback copy of the U-Boot environment could not be read/.test(t) && !offered.test(t)
     && !/fwu_starter/.test(upload()), 'a fallback copy nv could not read offers no write');
  for (const pend of [undefined, 'x']) {
    t = await fwText({ env: { sw_active: '0', sw_commit: '0', sw_tryactive: pend }, fallback: {}, slots: {}, exe: '/bin/confd' });
    ok(/cannot tell whether a trial is pending/.test(t) && !offered.test(t) && !/fwu_starter/.test(upload()),
       `a trial state of ${pend === undefined ? 'none at all' : `'${pend}'`} offers no write, on its card or as a command`);
  }
  t = await fwText({ ...trialFW, exe: '/etc/config/confd/confd' });
  ok(/override in \/etc\/config is in use/.test(t), 'a confd run from /etc/config is an override');
  t = await fwText({ ...trialFW, env: { sw_active: '1', sw_commit: '1', sw_tryactive: '2' }, exe: '/bin/confd',
                     slots: { 0: { kernel: 'Linux Kernel Image', built: 1600000000 } } });
  ok(/Try partition 0/.test(t) && !/Try partition 1/.test(t), 'committed, Try is offered on the other slot only');
  t = await fwText({ ...trialFW, env: { sw_active: '1', sw_commit: '1', sw_tryactive: '2' }, exe: '/bin/confd' });
  ok(!/Try partition/.test(t) && /holds no kernel the bootloader would boot/.test(t),
     'a slot with no uImage header gets no Try button, and says why');
  t = await fwText({ ...trialFW, exe: '/bin/confd', dev_confirm_arp: '192.168.1.2', dev_breadcrumbs: true });
  ok(/confirm-arp is set \(address 192\.168\.1\.2\)/.test(t) && /breadcrumbs\.on is present/.test(t),
     'the running slot card carries both notes next to Commit');
  t = await fwText({ ...trialFW, exe: '/bin/confd' });
  ok(!/confirm-arp|breadcrumbs/.test(t), 'and neither without the files');

  /* The Reboot button while a write runs. The follow loop that a running state
     starts is parked: its poll answers and its nap never ends. */
  const fwm = await import(join(root, 'web', 'firmware.js'));
  const rebootBtn = () => {
    let b = null;
    const visit = (n) => { if (n.classList && n.classList.contains('cost-reboot')) b = n; (n.children || []).forEach(visit); };
    visit(doc.querySelector('#parts'));
    return b;
  };
  /* Before the parked loops below, which leave a follow running for good.
     A write started from this page: the button was rendered before it, so it
     is held when the write starts, not only by the next render. */
  const idleFW = { ...trialFW, exe: '/bin/confd' };
  await fwText(idleFW);
  const btn0 = rebootBtn();
  let seen = null;
  const keepGet = fwm.followDeps.get, keepFetch = globalThis.fetch, keepConfirm = globalThis.confirm;
  fwm.followDeps.get = async () => {
    seen = { disabled: btn0.disabled, title: btn0.title };
    return { write: { state: 'ok', slot: '0', rc: '', log: '' } };
  };
  globalThis.confirm = () => true;
  let atPost = null;
  let postBody = '';
  globalThis.fetch = async (path, opts) => {
    if (!(opts && opts.method === 'POST')) return keepFetch(path, opts);
    atPost = { disabled: btn0.disabled, title: btn0.title, upload: upload() };
    postBody = String(opts.body || '');
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  };
  await fwm.writeImage('0', idleFW);
  for (let i = 0; i < 20 && rebootBtn() === btn0; i++) await new Promise((r) => setTimeout(r, 0));
  fwm.followDeps.get = keepGet; globalThis.fetch = keepFetch; globalThis.confirm = keepConfirm;
  ok(seen && seen.disabled === true && /being written/.test(seen && seen.title),
     'reboot: a write started on this page turns the button off from the start');
  ok(rebootBtn() !== btn0 && !rebootBtn().disabled, 'reboot: and the render after the write turns it on');
  ok(atPost && atPost.disabled === true && /being written/.test(atPost.title),
     'reboot: the button is already off while the write request is pending');
  ok(atPost && !/fwu_starter|cat > \/tmp\/img\.tar/.test(atPost.upload) && /Partition 0 is being written/.test(atPost.upload),
     'write: the commands under the upload neither copy nor write while the request is pending');
  ok(/(^|&)action=write(&|$)/.test(postBody) && /(^|&)sha256=/.test(postBody),
     'write: the request names the SHA-256 of the upload it means');
  /* A request that fails or is refused gives the button back. */
  for (const post of [async () => ({ ok: true, json: async () => ({ ok: false, error: 'refused' }) }),
                      async () => { throw new Error('network'); }]) {
    await fwText(idleFW);
    const b1 = rebootBtn();
    const up1 = upload();
    globalThis.confirm = () => true;
    globalThis.fetch = async (path, opts) => (opts && opts.method === 'POST' ? post() : keepFetch(path, opts));
    await fwm.writeImage('0', idleFW);
    globalThis.fetch = keepFetch; globalThis.confirm = keepConfirm;
    ok(b1.disabled === false, 'reboot: a write request that is refused or fails leaves the button on');
    ok(upload() === up1 && /cat > \/tmp\/img\.tar/.test(up1), 'write: and puts the commands under the upload back');
    ok(/'md5sum \/tmp\/img\.tar'/.test(up1) && !/sha256sum/.test(up1),
       'write: the copy is compared with a command the stock-based image has');
  }
  /* What Try asks: the image the partition holds, and that a file only
     uploaded is not in it. Through the button, the upload and the write. */
  {
    const slotFW = (kernel) => ({ exe: '/bin/confd', fallback: { sw_commit: '1' }, build: {},
      env: { sw_active: '1', sw_commit: '1', sw_tryactive: '2', sw_version0: 'VERSION-0' },
      slots: { 0: { kernel, built: 1600000000 } } });
    const asked = [];
    const tryIt = async (fw) => {
      await fwText(fw);
      globalThis.confirm = (t) => { asked.push(t); return false; };
      await all1(doc.querySelector('#parts'), (n) => n.tagName === 'button' && /Try partition 0/.test(textOf(n))).onclick();
      globalThis.confirm = keepConfirm;
      return asked.pop();
    };
    const all1 = (n, pred) => (pred(n) ? n : (n.children || []).reduce((a, c) => a || all1(c, pred), null));
    const STOCK = slotFW('Linux Kernel Image');
    let q = await tryIt(STOCK);
    ok(/It holds the stock firmware \(.*U-Boot records VERSION-0\)/.test(q) && !/uploaded/.test(q)
       && /boots once, at the next reboot/.test(q), 'try: the question says which firmware and version the partition holds');
    q = await tryIt(slotFW('Linux-6.18.70'));
    ok(/It holds odi-oss \(kernel .Linux-6\.18\.70., built 2020-09-13/.test(q), 'try: and for odi-oss the kernel and its date');
    const keepX = globalThis.XMLHttpRequest;
    globalThis.XMLHttpRequest = class { constructor() { this.upload = {}; } open() {}
      send() { this.status = 200; this.responseText = `{"ok":true,"bytes":10,"sha256":"${'ab'.repeat(32)}"}`; this.onload(); } };
    API['/api/firmware'] = STOCK;
    const sent = doc.createElement('div');
    fwm.sendImage({ name: 'img.tar', size: 10 }, sent);
    globalThis.XMLHttpRequest = keepX;
    ok(textOf(sent).includes('sha256 ' + 'ab'.repeat(32)), 'upload: the page shows the SHA-256 the daemon answered');
    q = await tryIt(STOCK);
    ok(/file you uploaded has not been written/.test(q), 'try: with a file only uploaded it says that it is not written yet');
    globalThis.confirm = () => true;
    let named = '';
    globalThis.fetch = async (path, opts) => {
      if (!(opts && opts.method === 'POST')) return keepFetch(path, opts);
      named = new URLSearchParams(String(opts.body || '')).get('sha256');
      return { ok: true, json: async () => ({ ok: true }) };
    };
    API['/api/firmware'] = { ...STOCK, write: { state: 'failed', slot: '0', rc: '1', log: '' } };
    await fwm.writeImage('0', STOCK);
    ok(named === 'ab'.repeat(32), 'write: the hash named is the one the upload answered');
    q = await tryIt(STOCK);
    ok(/file you uploaded has not been written/.test(q), 'try: still said after a write that failed');
    globalThis.confirm = () => true;
    API['/api/firmware'] = STOCK;
    await fwm.writeImage('0', STOCK);
    globalThis.fetch = keepFetch; globalThis.confirm = keepConfirm;
    q = await tryIt(STOCK);
    ok(!/uploaded/.test(q), 'try: and not once it was written');
  }
  /* A writer that is gone with no recorded result: the page says so, and Reboot is not held. */
  await fwText({ ...idleFW, write: { state: 'unknown', pid: '4242', slot: '0', rc: '', log: '' } });
  ok(rebootBtn().disabled === false && /ended without recording a result/.test(textOf(doc.querySelector('#parts'))),
     'reboot: an unknown write result leaves Reboot on and says the writer is gone');

  /* The write log keeps only the last redraw of a \r progress line, so the
     erase progress is one short line and not thousands run together. */
  const erase = 'fwu: erasing /dev/mtd7\n\rErasing 4 Kibyte @ 0 -  0% complete.'
    + '\rErasing 4 Kibyte @ 23c000 - 91% complete.\rErasing 4 Kibyte @ 23d000 - 91% complete.\r\n'
    + 'fwu: writing rootfs to /dev/mtd7\r\n';
  ok(fwm.writeLogText(erase) === 'fwu: erasing /dev/mtd7\nErasing 4 Kibyte @ 23d000 - 91% complete.\n'
     + 'fwu: writing rootfs to /dev/mtd7', 'write log: a \\r progress line shows only its last state');
  ok(fwm.writeLogText('a\nb\n') === 'a\nb' && fwm.writeLogText(undefined) === '',
     'write log: plain lines are kept, and no log is an empty one');

  const keepSleep = fwm.followDeps.sleep;
  fwm.followDeps.sleep = () => new Promise(() => {});
  await fwText({ ...trialFW, exe: '/bin/confd', write: { state: 'running', pid: '4242', slot: '0', rc: '', log: '' } });
  ok(rebootBtn() && rebootBtn().disabled === true && /being written/.test(rebootBtn().title),
     'reboot: the button is off while a write runs, and says why');
  await fwText({ env: { sw_active: '0', sw_commit: '0', sw_tryactive: '2' }, fallback: {}, slots: {}, exe: '/bin/confd',
                 write: { state: 'running', pid: '4242', slot: '1', rc: '', log: '' } });
  ok(!/fwu_starter|cat > \/tmp\/img\.tar/.test(upload()) && /Partition 1 is being written/.test(upload()),
     'while a write runs the commands under the upload neither copy nor write an image');
  await fwText({ ...trialFW, exe: '/bin/confd', write: { state: 'ok', pid: '4242', slot: '0', rc: '', log: '' } });
  ok(rebootBtn() && !rebootBtn().disabled, 'reboot: and on again once the write is no longer running');
  await fwText({ ...trialFW, exe: '/bin/confd' });
  ok(rebootBtn() && !rebootBtn().disabled, 'reboot: and on when there is no write at all');

  fwm.followDeps.sleep = keepSleep;
  API['/api/firmware'] = keep;
}

/* --- indented continuation lines ----------------------------------------- */
const tod = parseOmci(OMCI[131]).instances[0];
ok(!tod.groups.length, 'ME 131 ToDInfo sub-lines do not become sub-tables');
ok(/Sequence number/.test(attr(tod, 'ToDInfo') || ''),
   'they are folded into the attribute they belong to');

/* The active partition (sw_active=0 in the stub env) holds ODI-260910-...,
   while the captured ME 7 reports V1.0-220923 -- which is exactly the real
   situation on these sticks today: the versioned image has not been flashed.
   The card must say so and name the key that fixes it: that of image 1, which
   the capture has as the running one. */
ok(/is not what the OLT was told/.test(text),
   'a version the active partition does not hold is reported as such');
ok(/OMCI_SW_VER2/.test(text) && /identity switch/.test(text),
   'and the fix names the key and the switch that report it on this image');
ok(!/sw_custom_version/.test(text), 'not the stock-only nv variable');

/* --- this image own settings table --------------------------------------- */
const state = await import(join(root, 'web', 'state.js'));
const { withPairs } = await import(join(root, 'web', 'save.js'));
const { EDITS } = state;
const walk = (n, f) => { f(n); for (const c of n.children || []) walk(c, f); };
/* The editable subtabs, each its own host now that Config is grouped. */
const GROUP_HOSTS = ['line', 'vlan', 'identity', 'expert', 'network', 'services', 'other', 'system'].map((g) => '#set-' + g);
const hostsOf = (sel) => (sel === '#common' ? GROUP_HOSTS : [sel]).map((h) => doc.querySelector(h));
const rowsOf = (sel) => {
  const out = [];
  for (const host of hostsOf(sel)) walk(host, (n) => { if (n.classList && n.classList.contains('setting')) out.push(n); });
  return out;
};
const inputsOf = (sel) => {
  let n = 0;
  /* A table editor is one control, however many rows it holds. */
  const count = (x) => {
    if (x.classList && x.classList.contains('fme')) { n++; return; }
    if (x.tagName === 'input' || x.tagName === 'select') n++;
    for (const c of x.children || []) count(c);
  };
  for (const host of hostsOf(sel)) count(host);
  return n;
};
const tagsOf = (sel) => {
  const out = [];
  for (const host of hostsOf(sel)) {
    walk(host, (x) => {
      if (x.tagName === 'span' && x.classList && (x.classList.contains('tag') || x.classList.contains('cost'))) out.push(textOf(x));
    });
  }
  return out;
};
const allText = (sel) => hostsOf(sel).map(textOf).join('\n');

for (const r of SETT) S.SETTINGS[r.name] = r;
S.FW = API['/api/firmware'];
ok(state.imageAware(), 'the settings table makes the page image-aware');
renderAll();
const common = '#common';
/* Three keys have no row on a line with one VLAN: two are the choice on the VLAN
   subtab, and the outer VLAN is drawn in the choices that use it. */
const NO_ROW = ['VLAN_CFG_TYPE', 'VLAN_MANU_MODE', 'VLAN_MANU_OUTER_VID'];
ok(rowsOf(common).length === SETT.length - NO_ROW.length && !rowsOf(common).some((r) => NO_ROW.includes(r.dataset.name)),
   `Config shows the ${SETT.length} keys this image reads, less the ${NO_ROW.length} of the VLAN choice`);
const classTags = tagsOf(common).filter((t) => Object.values(state.CLASS_LABEL).includes(t));
ok(classTags.length === SETT.filter((r) => !r.pair).length - NO_ROW.length,
   'and every one of them carries its apply class, but a key written with its pair');
ok(tagsOf(common).includes('Interrupts internet') && tagsOf(common).includes('Live')
   && tagsOf(common).includes('Reboot'), 'the classes are the ones SETTINGS.md names');
const pairs = SETT.filter((r) => r.pair).length;
ok(inputsOf(common) === SETT.length - pairs - NO_ROW.length + 5,
   'every key is editable except the ones written with another (LOID_OLD)');
const stock = '#sections';
const { OWN_CONTROL } = await import(join(root, 'web', 'config.js'));
ok(rowsOf(stock).length === SCHEMA.length - SETT.length - OWN_CONTROL.length,
   'the stock keys are all on their own tab (the keys with a control of their own are on neither)');
ok(![stock, common].some((v) => /HOST_AUTONEG|Host port auto-negotiation|HOST_SERDES|Host port SerDes mode|Host port link mode/.test(textOf(doc.querySelector(v)))),
   'HOST_AUTONEG and HOST_SERDES are no schema rows: only the Host port control changes them');
ok(inputsOf(stock) === 0, 'and none of them can be edited there');
ok(doc.querySelector('#device-login').hidden === true,
   'the stock device-login section is not offered');

/* The two SERVICE RESTART keys are editable and validate as host[:port]. */
ok(tagsOf(common).includes('Service restart'), 'SYSLOG_SERVER / NTP_SERVER carry SERVICE RESTART');

/* Help text: one line shown, the rest behind Details, and nothing said twice.
   meta.tsv and settings.tsv were written apart, and the page used to print
   the syslog and NTP explanations twice over, and "re-ranges" on every VLAN
   row twice. */
const { splitHelp, GROUPS } = await import(join(root, 'web', 'config.js'));
for (const r of SETT) {
  const m = META.find((x) => x.name === r.name) || {};
  const h = splitHelp(m.help, r.note);
  const said = [h.first, h.rest, h.note].join(' ').split(/(?<=[.!?])\s+/).map((x) => x.toLowerCase().trim()).filter(Boolean);
  ok(new Set(said).size === said.length, `${r.name}: no sentence is shown twice`);
}
ok(splitHelp('One. Two.', 'Two. Three.').note === 'Three.', 'a note sentence already in the help is dropped');
ok(!/[.!?].+[.!?]/.test(splitHelp(META.find((x) => x.name === 'NTP_SERVER').help, '').first),
   'the visible help is one sentence');
const hpRow = { name: 'NTP_SERVER', type: 'hostport' };
const hp = (v) => valueProblem(hpRow, v);
ok(!hp('pool.ntp.org') && !hp('10.0.0.1') && !hp('10.0.0.1:514') && !hp('a-b.c:65535'),
   'hostport accepts hostnames, IPv4 literals and host:port');
ok(['a b', 'a"b', "a'b", 'h:0', 'h:70000', 'h:', ':1', '-h', 'h.'].every((v) => hp(v)),
   'hostport rejects spaces, quotes and bad ports');
ok(!hp(''), 'hostport accepts empty: it clears the key');
const hwv = (v) => valueProblem({ name: 'ONU_HW_VERSION', type: 'ascii14' }, v);
ok(!hwv('HW-2.1') && !hwv('12345678901234') && !hwv(''),
   'ascii14 accepts up to 14 printable characters, and empty (it clears the key)');
ok(['123456789012345', 'a"b', 'a<b', 'a&b', 'caf\u00e9', 'a\tb'].every((v) => hwv(v)),
   'ascii14 rejects 15 characters, a quote, < and &, and anything outside printable ASCII');
const vid = (v) => valueProblem({ name: 'ONU_VENDOR_ID', type: 'ascii4' }, v);
ok(!vid('ODI0') && !vid('AB D') && !vid(''),
   'ascii4 accepts exactly 4 printable characters, and empty (it clears the key)');
ok(['ODI', 'ODI01', 'a"bc', 'a<bc', 'a&bc', 'caf\u00e9', 'ab\tc'].every((v) => vid(v)),
   'ascii4 rejects 3 and 5 characters, a quote, < and &, and anything outside printable ASCII');
/* Types chosen by what reads the key: the page and the daemon (src/mib.c) agree. */
const vp = (type, v) => valueProblem({ name: 'X', type }, v);
ok(['10.20.30.1', '192.168.100.1', '1.0.0.1', '223.255.255.254'].every((v) => !vp('ipv4host', v)),
   'ipv4host accepts addresses the kernel takes');
ok(['0.0.0.0', '127.0.0.1', '224.0.0.1', '255.255.255.255', '192.168.010.1', '192.168.1', '1.2.3.4.5', '256.1.1.1']
  .every((v) => vp('ipv4host', v)), 'ipv4host rejects 0/8, loopback, multicast, broadcast, leading zeros and malformed');
/* The address and its netmask are judged together (src/mib.c lan_pair_refusal,
   network.sh valid_host): the same values are accepted and refused. */
{
  const { S: St, EDITS: Ed } = await import(join(root, 'web', 'state.js'));
  const addr = (v, name = 'LAN_IP_ADDR') => valueProblem({ name, type: 'ipv4host' }, v);
  const mask = (v, name = 'LAN_SUBNET') => valueProblem({ name, type: 'netmask' }, v);
  const keep = St.VALUES;
  St.VALUES = {};
  Ed.clear();
  ok(['192.168.1.0', '192.168.1.255', '10.0.0.0', '10.255.255.255'].every((v) => /network or broadcast/.test(addr(v))),
     'with no stored netmask the address is judged on a /24: network and broadcast are refused');
  ok(['192.168.1.1', '192.168.1.254', '10.0.0.1'].every((v) => !addr(v)), 'and its neighbours are accepted');
  ok(/network or broadcast/.test(addr('192.168.100.255', 'LAN_IP_ADDR2')) && !addr('192.168.100.1', 'LAN_IP_ADDR2'),
     'the second address is held to the same rule');
  St.VALUES = { LAN_SUBNET: '255.255.254.0', LAN_IP_ADDR: '192.168.0.0' };
  ok(/network or broadcast/.test(addr('192.168.1.255')) && !addr('192.168.1.0') && /network or broadcast/.test(addr('192.168.0.0')),
     'against the stored /23: 192.168.1.255 and 192.168.0.0 are refused, 192.168.1.0 is a host');
  ok(/netmask that makes/.test(mask('255.255.254.0')) && !mask('255.0.0.0'),
     'a netmask is judged against the stored address: the /23 makes 192.168.0.0 a network address, a /8 does not');
  Ed.set('LAN_SUBNET', '255.255.255.252');
  ok(/network or broadcast/.test(addr('192.168.1.7')) && /network or broadcast/.test(addr('192.168.1.4')) && !addr('192.168.1.5'),
     'a pending netmask edit counts: on a /30, .4 and .7 are refused, .5 is a host');
  Ed.clear();
  St.VALUES = { LAN_SUBNET: '255.0.255.0' };
  ok(!addr('192.168.1.255'), 'an unusable stored netmask is not this check (it has its own message)');
  St.VALUES = keep;
}
ok(['255.255.255.0', '255.0.0.0', '255.255.255.252', '255.255.128.0'].every((v) => !vp('netmask', v)),
   'netmask accepts ones then zeros from /8 to /30');
ok(['255.0.255.0', '0.0.0.0', '255.255.255.255', '255.255.255.254', '254.0.0.0', '255.255.255.1', '255.255.255.00']
  .every((v) => vp('netmask', v)), 'netmask rejects a gap in the ones, /0, /31, /32, shorter than /8 and leading zeros');
ok(!vp('gponsn', 'ODI0123456aB') && !vp('gponsn', 'TMBB0077D9B9'), 'gponsn accepts four characters and eight hex digits');
ok(['ODI12345678', 'ODI0123456789', 'ODI01234567G', 'OD 012345678', 'ODI"01234567', ''].every((v) => vp('gponsn', v)),
   'gponsn rejects 11 and 13 characters, a non-hex serial, a space and a quote');
{
  /* The serial number as 16 hex digits, a modem ID, and the way back. */
  const { snFromHex, snToHex } = await import(join(root, 'web', 'validate.js'));
  ok(snFromHex('4F44495800000009') === 'ODIX00000009' && snFromHex('4f44 4958-0000:00a9') === 'ODIX000000a9'
     && snFromHex(' 4F44.4958 0000 0009 ') === 'ODIX00000009',
     'serial in hex: 16 hex digits become four characters and eight digits, with or without separators');
  ok([' ', 'ODIX00000009', '4F4449580000000', '4F444958000000090', '4F44495800000g09', '0044495800000009',
      '4F44492000000009', '4F44492200000009', '4F44493C00000009', '4F44492600000009', '4F44497F00000009']
    .every((v) => snFromHex(v) === null),
     'serial in hex: not 16 hex digits, or a vendor id that is not four storable characters, is left alone');
  ok(snToHex('ODIX000000a9') === '4F444958000000A9' && snToHex('ODIX0000000') === null && snToHex('') === null
     && snFromHex(snToHex('TMBB0077D9B9')) === 'TMBB0077D9B9',
     'serial in hex: the stored form reads back as 16 hex digits, and round-trips');
  ok(/first eight/.test(vp('gponsn', '0044495800000009')) && /12 in all/.test(vp('gponsn', '4F4449580000000'))
     && !vp('gponsn', snFromHex('4F44495800000009')),
     'serial in hex: 16 digits with an unprintable vendor id say so, 15 get the usual message');
}
ok(!vp('hex20', '31323334353637383930'), 'hex20 accepts 20 hex digits');
ok(['3132333435363738393', '313233343536373839303132', '1234', 'zz323334353637383930'].every((v) => vp('hex20', v)),
   'hex20 rejects odd, longer, shorter and non-hex values (the kernel would read a shorter one as text)');
ok(!vp('str14', 'V1.1.6-2402021') && vp('str14', 'V1.1.6-24020212') && vp('str14', 'a"b') && vp('str14', 'caf\u00e9'),
   'strN accepts up to N printable characters and rejects one more, a quote and non-ASCII');
ok(!vp('elanmac', '023a21282716') && vp('elanmac', '010203040506') && vp('elanmac', '000000000000') && vp('elanmac', '0102030405'),
   'elanmac rejects a multicast and an all-zero address');
ok(!vp('mac', '023a21282716') && !vp('mac', '010203040506') && !vp('mac', '000000000000') && vp('mac', '0102030405'),
   'mac is plain 12 hex digits: HW_SERIAL_NO and WLAN_MAC_ADDR are not held to the unicast rule');
ok(S.SCHEMA.find((r) => r.name === 'ELAN_MAC_ADDR').type === 'elanmac'
   && S.SCHEMA.find((r) => r.name === 'HW_SERIAL_NO').type === 'mac', 'only ELAN_MAC_ADDR has the unicast type');
ok(['LAN_IP_ADDR', 'LAN_IP_ADDR2'].every((n) => S.SCHEMA.find((r) => r.name === n).type === 'ipv4host')
   && ['LAN_SUBNET', 'LAN_SUBNET2'].every((n) => S.SCHEMA.find((r) => r.name === n).type === 'netmask')
   && S.SCHEMA.find((r) => r.name === 'GPON_SN').type === 'gponsn'
   && S.SCHEMA.find((r) => r.name === 'GPON_PLOAM_PASSWD').type === 'hex20',
   'the schema gives the address, mask, serial number and PLOAM keys their checks');
const fwd = (v) => valueProblem({ name: 'RTK_DEVINFO_SPECVER', type: 'fwdop' }, v);
ok(!fwd('') && !fwd('0x1102:0x00') && !fwd('0x1102:0x00,0x110b') && !fwd('4354:0, 4363:16')
   && !fwd(Array.from({ length: 12 }, (_, i) => `${i}:0x02`).join(',')),
   'fwdop accepts empty, ENTITY and ENTITY:FWDOP in decimal or 0x hex, either separator, twelve entries');
ok(['0x1102:0x100', '0x10000', '65536', '0x1102:', 'zz', '0x1102:0x00:1', '0x1102,4354', '1:256',
  Array.from({ length: 13 }, (_, i) => `${i}`).join(',')].every((v) => fwd(v)),
   'fwdop rejects a code past 0xff, an entity past 65535, an empty code, text, a third field, an entity twice and 13 entries');
ok(S.SCHEMA.find((r) => r.name === 'RTK_DEVINFO_SPECVER').type === 'fwdop',
   'the schema gives RTK_DEVINFO_SPECVER the fwdop check');
const fme = (v) => valueProblem({ name: 'OMCI_FIXED_ME', type: 'fixedme' }, v);
ok(!fme('200:0x0011aa') && !fme('200:0x0011aa,201:01020304') && !fme('1:aa 65535:0XAB, 7:'+'ff'.repeat(25)) && !fme(''),
   'fixedme accepts one or more CLASS:HEX entries, either separator, and empty (it clears the key)');
ok(['0:aa', '65536:aa', '200aa', '200:abc', '200:zz', '200:0x', '200:aa,200:bb', '200:' + 'ff'.repeat(26),
  ',200:aa', '200:aa,', ...Array(1).fill(Array.from({ length: 17 }, (_, i) => `${i + 1}:aa`).join(','))].every((v) => fme(v)),
   'fixedme rejects class 0 and 65536, a missing colon, odd digits, non-hex, 26 bytes, a duplicate class and 17 entries');
ok(!fme(Array.from({ length: 16 }, (_, i) => `${i + 1}:aa`).join(',')), 'fixedme accepts sixteen entries');
ok(!fme('188:0x8001:1:0x0011aa') && !fme('188:32769:1:00,188:0x8001:2:ff 188:0xFFFF:16:' + 'ab'.repeat(25))
   && !fme('188:0:1:00,200:aa') && !fme('188:1:1:00 188:1:2:00 188:2:1:00'),
   'fixedme accepts CLASS:INSTANCE:ATTR:HEX, decimal or 0x instance, several attributes, and both forms on different classes');
ok(['188:0x8001:0:00', '188:0x8001:17:00', '188:0x8001:001:00x', '188:0x10000:1:00', '188:65536:1:00',
  '188:0x:1:00', '188:-1:1:00', '188:1:1', '188::1:00', '188:1::00', '188:1:2:3:00', '0xbc:1:1:00',
  '188:1:1:0', '188:1:1:0x', '188:1:1:' + 'ff'.repeat(26),
  '188:1:1:00,188:0x1:1:01', '188:0x8001:1:00 188:32769:1:01',   /* the same slot twice, spelled two ways */
  '188:00,188:1:1:00', '188:1:1:00,188:00']   /* a class in both forms, either order */
  .every((v) => fme(v)),
  'fixedme rejects attribute 0 and 17, an instance past 65535, a missing field, a slot twice and a class in both forms');
{
  const rows = fixedMeParse('200:0011aa,188:0x8001:1:ff');
  ok(rows.length === 2 && rows[0].inst === 'any' && rows[0].attr === 'any' && rows[0].hex === '0011aa'
     && rows[1].cls === '188' && rows[1].inst === '0x8001' && rows[1].attr === '1' && rows[1].hex === 'ff',
     'fixedMeParse: the legacy form reads as any/any, the entry form as typed');
  ok(fixedMeSerialise(rows) === '200:0011aa,188:0x8001:1:ff', 'fixedMeSerialise: the round trip keeps the text');
  ok(fixedMeSerialise([{ cls: '', inst: '', attr: '', hex: '' }, { cls: '5', inst: 'any', attr: '', hex: 'aa' }]) === '5:aa',
     'fixedMeSerialise: an empty row is dropped, any/empty is the legacy form');
  ok(fme(fixedMeSerialise([{ cls: '5', inst: '1', attr: '', hex: 'aa' }])), 'an unfinished row serialises to a string the check refuses');
  ok(fixedMeRowProblems({ cls: '0', inst: 'x', attr: '3', hex: 'a' }).cls && fixedMeRowProblems({ cls: '0', inst: 'x', attr: '3', hex: 'a' }).inst
     && fixedMeRowProblems({ cls: '0', inst: 'x', attr: '3', hex: 'a' }).hex && !fixedMeRowProblems({ cls: '5', inst: 'any', attr: '', hex: 'aa' }).inst,
     'fixedMeRowProblems names the fields that are wrong');
  /* The editor: one table row per entry, and a row it adds. */
  const ed = renderFixedMeEditor('200:0011aa,188:0x8001:1:ff', () => {});
  const trs = ed.tableLine.children[0].children[1].children;
  ok(trs.length === 2 && trs[0].inputs.map((i) => i.value).join('|') === '200|any|any|0011aa'
     && trs[1].inputs.map((i) => i.value).join('|') === '188|0x8001|1|ff',
     'the expert editor shows one row per entry, the legacy form as any/any');
  let seen = null;
  const ed2 = renderFixedMeEditor('', (v) => { seen = v; });
  ok(ed2.tableLine.children[0].children[1].children.length === 0, 'the expert editor with no value has no rows');
  ed2.children[2].onclick();
  const row0 = ed2.tableLine.children[0].children[1].children[0];
  row0.inputs[0].value = '188'; row0.inputs[0].oninput();
  ok(seen === '188:', 'a half-typed row is handed on as typed, so the check holds the save');
  row0.inputs[1].value = '0x8001'; row0.inputs[1].oninput();
  row0.inputs[2].value = '1'; row0.inputs[2].oninput();
  row0.inputs[3].value = '0011aa'; row0.inputs[3].oninput();
  ok(seen === '188:0x8001:1:0011aa' && !fme(seen), 'a finished row serialises to the entry form');
  ed2.children[2].onclick();
  const r1 = ed2.tableLine.children[0].children[1].children[1];
  r1.inputs[0].value = '188'; r1.inputs[0].oninput();
  r1.inputs[3].value = '00'; r1.inputs[3].oninput();
  ok(fme(seen) && /both forms/.test(fme(seen)), 'a legacy row for a class that has an entity says both forms');
  r1.children[4].children[0].onclick();
  ok(seen === '188:0x8001:1:0011aa', 'removing a row removes its entry');
}

/* --- the Topology tab: the MIB pointers as a graph ----------------------- */
{
  const { buildGraph, pathOf, renderTopology } = await import(join(root, 'web', 'topology.js'));
  const TOPO = ['262', '268', '266', '281', '130', '47', '45', '11', '329', '134', '84', '171'];
  const line = (isp) => Object.fromEntries(TOPO.map((c) =>
    [c, parseOmci(fx(`topology-${isp}/${c}.txt`))]));
  const of = (g, cls) => [...g.nodes.values()].filter((n) => n.cls === cls);

  /* ISP1: five unicast GEM ports behind mappers, bridge ports of TP type 3
     that name the GEM IW TPs, a multicast GEM, the UNI and the VEIP. */
  const g1 = buildGraph(line('isp1'));
  ok(of(g1, '268').length === 6 && of(g1, '268').every((n) => n.used),
     'topology ISP1: all six GEM ports reach a UNI');
  ok(of(g1, '130').length === 5 && of(g1, '130').every((n) => n.used),
     'topology ISP1: TP type 3 naming an IW TP goes through the mapper of that IW TP, as omcid reads it');
  ok(g1.notes.length === 1 && /VLAN tagging column/.test(g1.notes[0]) && of(g1, '47').every((n) => !n.lines.some((l) => /names IW TP/.test(l))),
     'topology ISP1: each mapper has the id of its IW TP, so both readings draw the same and nothing is said');
  ok(g1.dangling.length === 0, 'topology ISP1: no pointer names a missing entity');
  ok(of(g1, '262').filter((n) => n.used).length === 5 && of(g1, '262').filter((n) => !n.used).length === 11,
     'topology ISP1: five T-CONTs carry a GEM port, eleven carry none');
  ok(of(g1, '11')[0].used && of(g1, '329')[0].used, 'topology ISP1: the bridge carries the UNI and the VEIP');
  ok(of(g1, '47').some((n) => n.lines.includes('VLAN filter 10')), 'topology ISP1: a bridge port shows its ME 84 VLAN filter');
  {
    const t = g1.nodes.get('171/1');
    ok(t && t.col === 8 && g1.edges.some((e) => e.from === '11/257' && e.to === '171/1') && t.used,
       'topology ISP1: the UNI\'s ME 171 table gets a box in the VLAN column, linked from the UNI');
    ok(t && t.lines.join('|') === 'untagged → VLAN 1, priority 0|other double-tagged → dropped|other tagged → dropped',
       'topology ISP1: each ME 171 rule is said in words, read as the Services card reads it');
    ok(g1.edges.some((e) => e.from === '329/1537' && e.to === '171/2'),
       'topology ISP1: a table on the VEIP links from the VEIP');
  }
  const sel = pathOf('268/3', g1.edges);
  ok(sel.has('262/32769') && sel.has('130/2') && sel.has('329/1537') && !sel.has('268/4'),
     'topology: a GEM port\'s path runs from its T-CONT to the UNIs and leaves the other GEM ports out');

  /* ISP2: TP type 3 names the mapper itself; the bridge has the VEIP only. */
  const g2 = buildGraph(line('isp2'));
  ok(g2.edges.some((e) => e.from === '130/4098' && e.to === '47/4098'),
     'topology ISP2: TP type 3 naming a mapper links the mapper');
  ok(g2.notes.length === 1 && /VLAN tagging column/.test(g2.notes[0]),
     'topology ISP2: nothing read against G.988, only the VLAN column explained');
  ok(of(g2, '329')[0].used && !of(g2, '11')[0].used, 'topology ISP2: the VEIP is in use, the UNI is not');
  ok(g2.nodes.get('171/5').lines.join('|') === 'any double-tagged → unchanged|any tagged → unchanged',
     'topology ISP2: rules that filter on nothing and add nothing pass frames unchanged');

  /* The stock capture from RTL960x#282: one rule that rewrites VID 35 to 1600,
     on a UNI this dump does not hold, so the box stands alone. */
  {
    const g = buildGraph({ 171: parseOmci(OMCI[171]) });
    const t = g.nodes.get('171/2');
    ok(t && t.lines[0] === 'VLAN 35 → VLAN 1600' && !t.used,
       'topology: a VID translation rule is said in words, and a table on no drawn entity is not in use');
  }

  /* Hand-built, labelled: ISP1 without mapper 0x0002. The IW TP 0x0002 the
     bridge port names now has no mapper of that id, so only the omcid
     reading places it, and the page says so for that port alone. */
  const d130 = line('isp1')['130'];
  const g1b = buildGraph({ ...line('isp1'),
    130: { ...d130, instances: d130.instances.filter((i) => parseInt(i.id, 16) !== 2) } });
  ok(g1b.notes.length === 2 && /^A bridge port has TP type 3/.test(g1b.notes[0]) && /IW TP 0x0002/.test(g1b.notes[0]),
     'topology: a TP type 3 pointer the two readings place apart is said, once');
  ok(of(g1b, '47').filter((n) => n.lines.some((l) => /names IW TP/.test(l))).length === 1,
     'topology: and only that bridge port says it names an IW TP');

  /* Hand-built, labelled: an IW TP naming a GEM port that does not exist.
     Not a capture -- the shape is that of omcid (cli_row), the fault is invented. */
  const broken = { ...line('isp2'),
    266: parseOmci('266 GemIwTp 4097\n    GemCtpPtr                0063\n    IwOpt                    05\n1 row\n') };
  const g3 = buildGraph(broken);
  ok(g3.dangling.length === 1 && g3.dangling[0].target === 'ME 268 0x0063',
     'topology: a pointer to a missing entity is reported, not drawn');
  ok(!g3.nodes.get('266/4097').used && !g3.nodes.get('130/4098').used && g3.nodes.get('329/1537').used,
     'topology: with the GEM link broken, the IW TP and its mapper fall off the path; the VEIP keeps multicast');

  /* The page itself, through the same fetch stub as the Services tab. */
  const keepOmci = { ...OMCI };
  for (const [c, d] of Object.entries(line('isp1'))) OMCI[c] = fx(`topology-isp1/${c}.txt`);
  await renderTopology(true);
  const tg = doc.querySelector('#topo-graph');
  const tgText = textOf(tg);
  ok(tg.children.length === 2 && /GEM 1434/.test(tgText) && /VEIP 0x0601/.test(tgText),
     'topology: the tab renders the columns with the boxes in them');
  ok(/11 T-CONTs without an Alloc-ID/.test(tgText), 'topology: spare T-CONTs fold into one line');

  /* Shown again, the tab draws the connectors from where the boxes are now,
     without reading the tables again. */
  {
    const boxes = [];
    const walk = (n) => { if (n && n.dataset && n.dataset.key) boxes.push(n); for (const c of (n && n.children) || []) walk(c); };
    walk(tg);
    boxes.forEach((b, i) => { b.getBoundingClientRect = () => ({ left: (i % 9) * 150, right: (i % 9) * 150 + 100, top: i * 30, height: 20, width: 100 }); });
    const svg = new El('svg');
    svg.removeChild = (c) => { svg.children.splice(svg.children.indexOf(c), 1); };
    Object.defineProperty(svg, 'firstChild', { get: () => svg.children[0] || null });
    Object.assign(tg, {
      getBoundingClientRect: () => ({ left: 0, right: 1200, top: 0, height: 900, width: 1200 }),
      querySelector: (q) => (q === 'svg.topo-lines' ? svg : null),
      querySelectorAll: (q) => (q === '.topo-box' ? boxes : []),
      scrollWidth: 1200, scrollHeight: 900, scrollLeft: 0, scrollTop: 0,
    });
    OMCI_ASKED.length = 0;
    await renderTopology();
    ok(boxes.length > 0 && svg.children.length > 0 && OMCI_ASKED.length === 0,
       'topology: shown again, the connectors are drawn anew and no table is read again');
    delete tg.getBoundingClientRect; delete tg.querySelector; delete tg.querySelectorAll;
  }
  ok(!/omcid reads each as that IW TP/.test(textOf(doc.querySelector('#topo-facts'))),
     'topology: no TP type 3 note on ISP1');

  /* A cut dump draws what it has and says the rest is missing. */
  OMCI[268] = { raw: fx('topology-isp1/268.txt'), truncated: true };
  await renderTopology(true);
  ok(/Read only in part[^]*ME 268/.test(textOf(doc.querySelector('#topo-facts'))),
     'topology: a dump cut short is named as read only in part');

  /* A timeout ends the reads: the other tables are named, not asked for. */
  OMCI[268] = { ok: false, error: 'omcicli timed out; omci_app may be stuck' };
  OMCI_ASKED.length = 0;
  await renderTopology(true);
  ok(OMCI_ASKED.join(',') === '262,268' && /Not read: ME 268, ME 266[^]*ME 171/.test(textOf(doc.querySelector('#topo-facts'))),
     'topology: after one timeout no other table is read, and every one left is named');

  /* An empty T-CONT table is an incomplete read: the ONU always makes them. */
  OMCI[268] = fx('topology-isp1/268.txt');
  OMCI[262] = '0 rows\n';
  await renderTopology(true);
  ok(/Not read: ME 262/.test(textOf(doc.querySelector('#topo-facts'))),
     'topology: no T-CONT at all is taken for a read that came back incomplete');

  /* A pointer into a table that was not read is not said to name nothing. */
  {
    const facts = () => textOf(doc.querySelector('#topo-facts'));
    ok(!/does not exist/.test(facts()), 'topology: with ME 262 not read, no T-CONT pointer is said to name nothing');
    for (const c of ['266', '130']) {
      OMCI[262] = fx('topology-isp1/262.txt');
      OMCI[c] = { ok: false, error: 'refused' };
      await renderTopology(true);
      ok(new RegExp('Not read: ME ' + c).test(facts()) && !/does not exist|omcid reads each/.test(facts()),
         `topology: with ME ${c} not read, no pointer is said to name nothing and no TP type 3 note is drawn from it`);
      ok(!/no p-bit points anywhere/.test(textOf(tg)), `topology: with ME ${c} not read, no mapper is said to point nowhere`);
      OMCI[c] = fx(`topology-isp1/${c}.txt`);
    }
  }

  {
    const bare = { ...d130, instances: d130.instances.map((i) => ({ ...i,
      attrs: i.attrs.map(([k, v]) => [k, /^IwTpPtrPbit/.test(k) ? '0xffff' : v]) })) };
    const g = buildGraph({ ...line('isp1'), 266: { instances: [] }, 130: bare }, new Set(['266']));
    const maps = [...g.nodes.values()].filter((n) => n.cls === '130');
    ok(maps.length && maps.every((n) => n.lines.includes('no p-bit points anywhere')),
       'topology: a mapper with no p-bit pointer set says so, also with the IW TPs unread');
  }

  /* TP type 3 may name an IW TP or a mapper: with the IW TPs unread and no
     mapper of that id, neither is said to be missing. */
  {
    const g = buildGraph({ ...line('isp1'), 266: { instances: [] },
      130: { ...d130, instances: d130.instances.filter((i) => parseInt(i.id, 16) !== 2) } }, new Set(['266']));
    ok(g.dangling.length === 0, 'topology: a TP type 3 pointer is not judged while the IW TPs are unread');
  }

  /* Nothing to draw: the notes of the read before do not stay. */
  for (const c of TOPO) OMCI[c] = '0 rows\n';
  await renderTopology(true);
  ok(textOf(doc.querySelector('#topo-facts')) === '',
     'topology: an empty read again clears the notes of the read before');

  /* ISP2: the Ethernet UNI the ONU made sits unbridged and is not flagged. */
  for (const c of TOPO) OMCI[c] = fx(`topology-isp2/${c}.txt`);
  await renderTopology(true);
  ok(!/stored, not in a path/.test(textOf(doc.querySelector('#topo-graph'))),
     'topology ISP2: what the ONU made for itself is not flagged as unused');
  for (const k of Object.keys(OMCI)) delete OMCI[k];
  Object.assign(OMCI, keepOmci);

  /* The connectors are measured from the boxes. On a hidden tab every box is
     0 x 0, so a resize there must keep the drawing rather than stack every
     connector in the corner. */
  const { drawEdges } = await import(join(root, 'web', 'topology.js'));
  const gd = { nodes: new Map([['a', { used: true }], ['b', { used: true }]]), edges: [{ from: 'a', to: 'b' }] };
  const lines = new El('svg');
  lines.removeChild = (c) => { lines.children.splice(lines.children.indexOf(c), 1); };
  Object.defineProperty(lines, 'firstChild', { get: () => lines.children[0] || null });
  let shown = true;
  const rect = (x, w) => () => (shown ? { left: x, right: x + w, top: 0, height: 20, width: w } : { left: 0, right: 0, top: 0, height: 0, width: 0 });
  const box = (k, x) => Object.assign(new El('div'), { getBoundingClientRect: rect(x, 100), dataset: { key: k } });
  const fakeHost = {
    dataset: {}, scrollWidth: 400, scrollHeight: 40, scrollLeft: 0, scrollTop: 0,
    getBoundingClientRect: rect(0, 400),
    querySelector: (q) => (q === 'svg.topo-lines' ? lines : null),
    querySelectorAll: (q) => (q === '.topo-box' ? [box('a', 0), box('b', 300)] : []),
  };
  drawEdges(fakeHost, gd);
  const drawn = lines.children.length === 1 && lines.children[0].getAttribute('d');
  ok(drawn === 'M100,10 C200,10 200,10 300,10', 'topology: a connector runs from the right of one box to the left of the next');
  shown = false;
  drawEdges(fakeHost, gd);
  ok(lines.children.length === 1 && lines.children[0].getAttribute('d') === drawn,
     'topology: measured while the tab is hidden, the connectors stay as they were');

  /* An edge that skips a column must not cross its boxes: a multicast IW TP
     (column 2) linked to a bridge port (column 4) skips the mapper column. */
  {
    const nodes = new Map([
      ['iw', { used: true, col: 2 }], ['m1', { used: true, col: 3 }], ['m2', { used: true, col: 3 }],
      ['bp', { used: true, col: 4 }], ['gem', { used: true, col: 1 }], ['iw2', { used: true, col: 2 }]]);
    const edges = [{ from: 'iw', to: 'bp' }, { from: 'gem', to: 'iw2' }, { from: 'iw2', to: 'm1' }];
    const lines2 = new El('svg');
    lines2.removeChild = (c) => { lines2.children.splice(lines2.children.indexOf(c), 1); };
    Object.defineProperty(lines2, 'firstChild', { get: () => lines2.children[0] || null });
    /* columns 100 wide, 50 apart; the mapper boxes sit between the IW TP and
       the bridge port, on the straight line between them */
    const rects = { iw: [0, 100, 40, 60], m1: [150, 250, 30, 90], m2: [150, 250, 100, 160],
      bp: [300, 400, 40, 60], gem: [-150, -50, 100, 120], iw2: [0, 100, 100, 120] };
    const mk = (k) => {
      const [l, r, t, b] = rects[k];
      return Object.assign(new El('div'), {
        getBoundingClientRect: () => ({ left: l, right: r, top: t, height: b - t, width: r - l }),
        dataset: { key: k } });
    };
    const host2 = {
      dataset: {}, scrollWidth: 500, scrollHeight: 200, scrollLeft: 0, scrollTop: 0,
      getBoundingClientRect: () => ({ left: 0, right: 500, top: 0, height: 200, width: 500 }),
      querySelector: (q) => (q === 'svg.topo-lines' ? lines2 : null),
      querySelectorAll: (q) => (q === '.topo-box' ? Object.keys(rects).map(mk) : []),
    };
    drawEdges(host2, { nodes, edges });
    const pathOfEdge = (f, t) => lines2.children.find((c) => c.dataset.from === f && c.dataset.to === t);
    /* sample the path data: M, L and cubic C segments */
    const sample = (d) => {
      const tok = d.match(/[MLC][^MLC]*/g).map((t) => [t[0], t.slice(1).trim().split(/[\s,]+/).map(Number)]);
      const pts = [];
      let cur = null;
      for (const [c, v] of tok) {
        if (c === 'M') { cur = [v[0], v[1]]; pts.push(cur); }
        else if (c === 'L') {
          for (let i = 1; i <= 20; i++) pts.push([cur[0] + (v[0] - cur[0]) * i / 20, cur[1] + (v[1] - cur[1]) * i / 20]);
          cur = [v[0], v[1]];
        } else {
          for (let i = 1; i <= 20; i++) {
            const t = i / 20; const u = 1 - t;
            pts.push([0, 1].map((k) => u * u * u * cur[k] + 3 * u * u * t * v[k] + 3 * u * t * t * v[2 + k] + t * t * t * v[4 + k]));
          }
          cur = [v[4], v[5]];
        }
      }
      return pts;
    };
    const inside = (pt, k) => { const [l, r, t, b] = rects[k]; return pt[0] > l && pt[0] < r && pt[1] > t && pt[1] < b; };
    const skip = pathOfEdge('iw', 'bp');
    const pts = sample(skip.getAttribute('d'));
    ok(!pts.some((pt) => inside(pt, 'm1') || inside(pt, 'm2')),
       'topology: an edge that skips the mapper column does not cross any box of it');
    ok(pts.some((pt) => pt[0] > 150 && pt[0] < 250 && pt[1] > 90 && pt[1] < 100),
       'topology: it runs along the free lane between the two boxes of the skipped column');
    const first = pts[0]; const last = pts[pts.length - 1];
    ok(first[0] === 100 && first[1] === 50 && last[0] === 300 && last[1] === 50,
       'topology: it still leaves the right of the source and enters the left of the target');
    ok(skip.dataset.from === 'iw' && skip.dataset.to === 'bp', 'topology: a rerouted edge keeps data-from and data-to for the selection');
    ok(pathOfEdge('gem', 'iw2').getAttribute('d') === 'M-50,110 C-25,110 -25,110 0,110',
       'topology: an edge between neighbouring columns is drawn as before');
    /* a column with one box: the lane goes below it */
    delete rects.m2;
    drawEdges(host2, { nodes, edges });
    const below = sample(pathOfEdge('iw', 'bp').getAttribute('d'));
    ok(!below.some((pt) => inside(pt, 'm1')) && below.some((pt) => pt[0] > 150 && pt[0] < 250 && pt[1] >= 90),
       'topology: with one box in the skipped column the lane runs below it');
  }
}

/* --- LAN_ROUTES: the static routes of the management interface ------------- */
{
  const V = await import(join(root, 'web', 'validate.js'));
  const { renderRoutesEditor } = await import(join(root, 'web', 'lanroutes.js'));
  const stock = { get: (k) => ({ LAN_IP_ADDR: '192.168.1.1', LAN_SUBNET: '255.255.255.0' })[k] };
  const rtp = (v, ctx = stock) => V.valueProblem({ name: 'LAN_ROUTES', type: 'routes' }, v, ctx);
  const two = 'default via 192.168.1.254,10.0.0.0/8 via 192.168.1.3';
  ok(S.SCHEMA.find((r) => r.name === 'LAN_ROUTES').type === 'routes', 'the schema gives LAN_ROUTES the routes check');
  /* parse and serialise */
  ok(JSON.stringify(V.routesParse('  default   via  192.168.1.254 ,  10.0.0.0/8 via 192.168.1.3 '))
     === JSON.stringify([{ dest: 'default', gw: '192.168.1.254' }, { dest: '10.0.0.0/8', gw: '192.168.1.3' }]),
     'routes: extra spaces around words and commas are read');
  ok(V.routesSerialise(V.routesParse('default via 192.168.1.254, 10.0.0.0/8   via 192.168.1.3')) === two,
     'routes: the serialised form is canonical, DEST via GW joined by a bare comma');
  ok(V.routesParse('').length === 0 && V.routesSerialise([]) === '' && V.routesSerialise([{ dest: '', gw: '' }]) === '',
     'routes: empty is no rows and no rows is empty');
  ok(V.routesSerialise([{ dest: '10.0.0.0/8', gw: '' }]) === '10.0.0.0/8 via ' && rtp('10.0.0.0/8 via '),
     'routes: an unfinished row goes out as typed and the check refuses it');
  ok(V.routesParse('10.0.0.0/8')[0].dest === '10.0.0.0/8' && V.routesParse('10.0.0.0/8')[0].gw === '',
     'routes: an entry that is not DEST via GW keeps its text');
  /* rows */
  const rp = V.routeRowProblems;
  ok(!rp({ dest: 'default', gw: '192.168.1.254' }).dest && !rp({ dest: '0.0.0.0/0', gw: '1.1.1.1' }).dest
     && !rp({ dest: '10.1.2.3/32', gw: '1.1.1.1' }).dest, 'routes: default, /0 and /32 destinations are fine');
  ok(/host bits/.test(rp({ dest: '10.0.0.1/8', gw: '1.1.1.1' }).dest) && /10\.0\.0\.0\/8/.test(rp({ dest: '10.0.0.1/8', gw: '1.1.1.1' }).dest),
     'routes: host bits in the destination say which network it is');
  ok(['10.0.0.0', '10.0.0.0/33', '10.0.0.0/', '10.0.0.0/08', 'Default', '999.0.0.0/8', ''].every((d) => rp({ dest: d, gw: '1.1.1.1' }).dest),
     'routes: no prefix, a prefix past 32, a leading zero, other spelling and a bad octet are refused');
  ok(rp({ dest: 'default', gw: '1.2.3.999' }).gw && rp({ dest: 'default', gw: '' }).gw && !rp({ dest: 'default', gw: '1.2.3.4' }).gw,
     'routes: a gateway is an IPv4 address');
  /* sets */
  ok(V.routesSetProblem([{ dest: 'default' }, { dest: '0.0.0.0/0' }]) && V.routesSetProblem([{ dest: '10.0.0.0/8' }, { dest: '10.0.0.0/8' }])
     && !V.routesSetProblem([{ dest: '10.0.0.0/8' }, { dest: '10.0.0.0/16' }]),
     'routes: a destination twice is refused, default and 0.0.0.0/0 being one, but two prefixes of one network are fine');
  ok(V.routesSetProblem(Array.from({ length: 9 }, (_, i) => ({ dest: `10.${i}.0.0/16` }))) && !V.routesSetProblem(Array.from({ length: 8 }, (_, i) => ({ dest: `10.${i}.0.0/16` }))),
     'routes: eight at most');
  /* gateways against the management subnets */
  ok(/stick itself/.test(rtp('default via 192.168.1.1')) && /network or broadcast/.test(rtp('default via 192.168.1.255'))
     && /network or broadcast/.test(rtp('default via 192.168.1.0')), 'routes: the address of the stick and the network and broadcast addresses are not gateways');
  ok(rtp('') === null && rtp(two) === null && rtp('default via 192.168.1.254, 10.0.0.0/8 via 192.168.1.3') === null,
     'routes: empty, and entries with the gateway on the first subnet, are fine (a space after the comma too)');
  ok(/not inside 192\.168\.1\.0\/24/.test(rtp('default via 10.9.9.9')), 'routes: a gateway outside the subnet says which subnet');
  const second = { get: (k) => ({ LAN_IP_ADDR: '192.168.1.1', LAN_SUBNET: '255.255.255.0', LAN_ENABLE_IP2: '1',
    LAN_IP_ADDR2: '172.20.0.1', LAN_SUBNET2: '255.255.0.0' })[k] };
  ok(rtp('default via 172.20.9.9', second) === null && rtp('default via 192.168.1.9', second) === null
     && /or 172\.20\.0\.0\/16/.test(rtp('default via 10.9.9.9', second)),
     'routes: the second subnet counts while the second address is on');
  ok(/not inside/.test(rtp('default via 172.20.9.9', { get: (k) => ({ ...Object.fromEntries(['LAN_IP_ADDR', 'LAN_SUBNET'].map((n) => [n, stock.get(n)])),
    LAN_ENABLE_IP2: '0', LAN_IP_ADDR2: '172.20.0.1' })[k] })), 'routes: the second subnet does not count while the second address is off');
  ok(rtp('default via 10.9.9.9', { get: () => '1' }) === null, 'routes: while an address is not usable yet the gateway is not judged');
  /* an address edit that leaves a stored gateway outside */
  const held = { get: (k) => ({ LAN_IP_ADDR: '192.168.1.1', LAN_SUBNET: '255.255.255.0', LAN_ROUTES: two })[k] };
  ok(/change the static routes/.test(V.keyRuleProblem('LAN_IP_ADDR', '10.1.1.1', held)) && V.keyRuleProblem('LAN_IP_ADDR', '192.168.1.5', held) === null
     && /change the static routes/.test(V.keyRuleProblem('LAN_SUBNET', '255.255.255.128', { get: (k) => (k === 'LAN_IP_ADDR' ? '192.168.1.1' : held.get(k)) })),
     'routes: an address or netmask change that leaves a stored gateway outside is refused until the routes change with it');
  /* the editor */
  const ed = renderRoutesEditor(two, () => {});
  const body = ed.tableLine.children[0].children[1];
  ok(body.children.length === 2 && body.children[0].inputs.map((i) => i.value).join('|') === 'default|192.168.1.254'
     && body.children[1].inputs.map((i) => i.value).join('|') === '10.0.0.0/8|192.168.1.3', 'routes editor: one row per route');
  const none = renderRoutesEditor('', () => {});
  ok(none.tableLine.children[0].children[1].children.length === 0 && /No static routes/.test(JSON.stringify(none.children[1])),
     'routes editor: with no value there are no rows, and a line says what routes are for');
  ok(none.tableLine.children[0].hidden === true && ed.tableLine.children[0].hidden === false,
     'routes editor: the column heads show only while there is a row');
  let seen = null;
  const ed3 = renderRoutesEditor('', (v) => { seen = v; });
  ed3.children[2].onclick();
  const r0 = ed3.tableLine.children[0].children[1].children[0];
  r0.inputs[0].value = ' 10.0.0.0/8 '; r0.inputs[0].oninput();
  ok(seen === '10.0.0.0/8 via ' && rtp(seen), 'routes editor: a half-typed row is handed on as typed, so the check holds the save');
  r0.inputs[1].value = '192.168.1.3'; r0.inputs[1].oninput();
  ok(seen === '10.0.0.0/8 via 192.168.1.3' && rtp(seen) === null, 'routes editor: a finished row serialises to the entry form');
  r0.inputs[0].value = '10.0.0.1/8'; r0.inputs[0].oninput();
  ok(/host bits/.test(JSON.stringify(ed3.children[1])) && r0.inputs[0].classList.contains('invalid'),
     'routes editor: an error is written under the table and the field is marked');
  r0.inputs[0].value = 'default'; r0.inputs[0].oninput();
  ed3.children[2].onclick();
  const r1b = ed3.tableLine.children[0].children[1].children[1];
  r1b.inputs[0].value = '0.0.0.0/0'; r1b.inputs[0].oninput();
  r1b.inputs[1].value = '192.168.1.2'; r1b.inputs[1].oninput();
  ok(/listed twice/.test(JSON.stringify(ed3.children[1])), 'routes editor: default and 0.0.0.0/0 together say the destination is listed twice');
  r1b.children[2].children[0].onclick();
  ok(seen === 'default via 192.168.1.3' && !/listed twice/.test(JSON.stringify(ed3.children[1])), 'routes editor: removing a row removes its route');
  const ed4 = renderRoutesEditor('', () => {});
  ed4.children[2].onclick();
  const shown = ed4.tableLine.children[0].hidden === false;
  ed4.tableLine.children[0].children[1].children[0].children[2].children[0].onclick();
  ok(shown && ed4.tableLine.children[0].hidden === true, 'routes editor: Add route shows the column heads, removing the last row hides them');
  for (let i = 0; i < 7; i++) ed3.children[2].onclick();
  ok(ed3.children[2].disabled === true && ed3.tableLine.children[0].children[1].children.length === 8, 'routes editor: Add is off at eight rows');
  /* the row: the table runs under it, an empty field keeps the badge column */
  const { renderRow } = await import(join(root, 'web', 'config.js'));
  const wrapR = renderRow(S.SCHEMA.find((r) => r.name === 'LAN_ROUTES'), false);
  const kids = wrapR.children;
  const ctl = kids.find((c) => c.className === 's-control');
  const line = ctl.children[0];
  ok(kids[kids.length - 1].classList.contains('s-table') && !ctl.children.some((c) => c.classList.contains('s-table'))
     && line.children[0].className === 's-field' && line.children[0].children.length === 0,
     'a table setting: the table is the last child of the row, and an empty field holds its place beside the badge');
}
/* The label column of a setting row is capped, so the field stays near its
   label on a wide screen, and a long value under Details wraps inside it. */
{
  const css = readFileSync(join(root, 'web', 'style.css'), 'utf8');
  ok(/\.setting \{\s*display: grid; grid-template-columns: minmax\(0, 576px\) minmax\(50%, 1fr\);/.test(css),
     'a setting row: the label column stops at 576px and the field takes at least half the row');
  ok(/\.s-more dd \{[^}]*overflow-wrap: anywhere;/.test(css),
     'a setting row: a long value under Details wraps inside the label column');
}
/* Every subtab is on screen at any width: the row wraps and never scrolls. */
{
  const css = readFileSync(join(root, 'web', 'style.css'), 'utf8');
  const rules = css.match(/\.subtabs[^{}]*\{[^}]*\}/g) || [];
  ok(rules.some((r) => /^\.subtabs \{[^}]*flex-wrap: wrap;/.test(r))
     && !rules.some((r) => /flex-wrap: nowrap|overflow/.test(r)), 'subtabs: the row wraps at every width, none scrolls out of sight');
  ok(/@media \(max-width: 720px\) \{[\s\S]*?\.subtabs \[role=tab\]\[aria-selected=true\] \{ font-weight: inherit;/.test(css),
     'subtabs: selecting one on a phone does not make it wider, so no other tab changes row');
}
/* The wizard heading takes the focus and shows no ring of its own. */
{
  const css = readFileSync(join(root, 'web', 'style.css'), 'utf8');
  const rules = css.match(/#wizard-title[^{}]*\{[^}]*\}/g) || [];
  ok(rules.some((r) => /outline: none;/.test(r)) && !rules.some((r) => /outline: (?!none)/.test(r)),
     'wizard: the step heading shows no focus ring');
}
/* scripts/shot.mjs signs in on the sign-in page, not with Basic auth, and by
   ids the two pages have. */
{
  const shot = readFileSync(join(root, 'scripts', 'shot.mjs'), 'utf8');
  const has = (page, ids) => {
    const html = readFileSync(join(root, 'web', page), 'utf8');
    return ids.every((id) => html.includes(`id="${id}"`) && shot.includes(`'#${id}'`));
  };
  ok(!/page\.authenticate/.test(shot) && has('login.html', ['user', 'pass', 'signin-go'])
     && has('index.html', ['pw-pass', 'pw-pass2', 'pw-save']), 'shot.mjs: signs in on the page and saves a password at the gate');
}
/* The header row has the height of the line pill before the pill is shown,
   so the page under it does not move down while it loads. That height is the
   pill's line (its font size times the body line height), its padding and
   border above and below, and the row's own padding. */
{
  const css = readFileSync(join(root, 'web', 'style.css'), 'utf8');
  const num = (re) => Number((css.match(re) || [])[1]);
  const pill = num(/\n\.linepill \{[^}]*font-size: ([\d.]+)px;/) * num(/\nbody \{[^}]*font: [\d.]+px\/([\d.]+) /)
    + 2 * num(/\n\.linepill \{[^}]*padding: ([\d.]+)px /) + 2 * num(/\n\.linepill \{[^}]*border: ([\d.]+)px solid/);
  const row = pill + 2 * num(/\n\.brand \{[^}]*padding: ([\d.]+)px 0;/);
  ok(/\n\* \{ box-sizing: border-box; \}/.test(css)
     && Math.abs(num(/\n\.brand \{[^}]*min-height: ([\d.]+)px;/) - row) < 0.01,
     'header: the brand row reserves the height of the line pill');
}
{
  const setting = (n) => SETT.find((r) => r.name === n);
  ok(['VLAN_CFG_TYPE', 'VLAN_MANU_MODE', 'VLAN_MANU_TAG_VID', 'VLAN_MANU_TAG_PRI']
    .every((n) => setting(n) && setting(n).apply === 'live' && setting(n).action === 'omci'),
  'the four VLAN keys are live and applied by omci');
  ok(setting('OLT_SW_DOWNLOAD').apply === 'live' && setting('OLT_SW_DOWNLOAD').action === 'none',
    'OLT_SW_DOWNLOAD is live with nothing to apply');
  ok(setting('OMCI_ACCEPT_REBOOT').apply === 'live' && setting('OMCI_ACCEPT_REBOOT').action === 'none',
    'OMCI_ACCEPT_REBOOT is live with nothing to apply');
  ok(['ONU_HW_VERSION', 'ONU_VENDOR_ID', 'OMCI_UNKNOWN_ME_OK', 'OMCI_FIXED_ME', 'GPON_SN'].every((n) => setting(n).apply === 'internet' && setting(n).action === 'omci'),
    'the hardware version, vendor id, unknown-entity answers and serial number re-register the ONU');
  /* A value that can cut the service says so in its own label, and the
     one that cannot does not: the choice is made in the dropdown, where the
     help text is not. */
  const opts = (n) => Object.fromEntries(META.find((x) => x.name === n).options.split('|')
    .map((p) => [p.slice(0, p.indexOf('=')), p.slice(p.indexOf('=') + 1)]));
  const cuts = /service stops unless the router tags/;
  const mode = opts('VLAN_MANU_MODE');
  ok(META.find((x) => x.name === 'VLAN_MANU_MODE').options.split('|').map((p) => p[0]).join(',') === '1,0'
     && /Stick tags/.test(mode[1]) && /Router tags \(transparent\)/.test(mode[0]),
    'VLAN_MANU_MODE offers stick tags and router tags (transparent)');
  ok(cuts.test(mode[0]) && !cuts.test(mode[1]),
    'VLAN_MANU_MODE: router tags says the service stops unless the router tags, stick tags does not');
  const type = opts('VLAN_CFG_TYPE');
  ok(cuts.test(type[0]) && !cuts.test(type[1]),
    'VLAN_CFG_TYPE: transparent says the service stops unless the router tags, manual does not');
  ok(/silently missing/.test(opts('OMCI_UNKNOWN_ME_OK')[1]) && !/missing/.test(opts('OMCI_UNKNOWN_ME_OK')[0]),
    'OMCI_UNKNOWN_ME_OK: on names its risk in the label, off does not');
  ok(Object.values(opts('OLT_SW_DOWNLOAD')).every((l) => /service is not touched/.test(l)),
    'OLT_SW_DOWNLOAD: both values say the service is not touched');
  ok(/removes it at once/.test(opts('LAN_ENABLE_IP2')[0]),
    'LAN_ENABLE_IP2: off says the address goes at once');
  /* The first sentence is the one shown without opening Details. */
  const first = (n) => splitHelp(META.find((x) => x.name === n).help,
    (SETT.find((r) => r.name === n) || {}).note).first;
  for (const [n, re] of [['VLAN_CFG_TYPE', /service then stops/], ['VLAN_MANU_MODE', /service stops/],
    ['VLAN_MANU_TAG_VID', /stops the service at once/], ['GPON_SN', /no service/],
    ['GPON_PLOAM_PASSWD', /refuses the ONU/], ['LOID', /refuses the ONU/]]) {
    ok(re.test(first(n)), `${n}: the visible help says how a value can cut the service`);
  }
  ok(['ONU_HW_VERSION', 'ONU_VENDOR_ID', 'OLT_SW_DOWNLOAD', 'OMCI_ACCEPT_REBOOT'].every((n) => GROUPS.identity.includes(n)),
    'the new OLT-facing keys sit on the ONU identity subtab');
  ok(GROUPS.expert.join() === 'OMCI_UNKNOWN_ME_OK,OMCI_FIXED_ME,OMCI_VEIP,OMCI_VEIP_SLOT_ID,OMCI_PRIVATE_ME,OMCI_POTS_PORTS,OMCI_POTS_SLOT_ID,OMCI_VOIP_LINE_REPORT'
     && !GROUPS.identity.includes('OMCI_FIXED_ME') && !GROUPS.identity.includes('OMCI_UNKNOWN_ME_OK'),
    'the unknown-entity, fixed-entity, VEIP and vendor-private keys are expert settings, not in the ONU identity list');
  ok(['OMCI_VEIP', 'OMCI_VEIP_SLOT_ID', 'OMCI_PRIVATE_ME'].every((n) => setting(n).apply === 'internet' && setting(n).action === 'omci'),
    'the VEIP, VEIP slot and vendor-private keys re-register the ONU');
  ok(setting('OMCI_VEIP').unset === '1' && setting('OMCI_PRIVATE_ME').unset === '1',
    'the VEIP and the vendor-private entities are created while the key is unset');
  const veipOpts = META.find((x) => x.name === 'OMCI_VEIP').options.split('|').map((p) => p[0]).join(',');
  ok(veipOpts === '1,0' && /PPTP-only/.test(opts('OMCI_VEIP')[0]),
    'OMCI_VEIP offers create and none, and none says what it means');
  ok(META.find((x) => x.name === 'OMCI_VEIP_SLOT_ID').range === '2-254',
    'OMCI_VEIP_SLOT_ID takes a slot of 2 to 254');
}

EDITS.set('LOID', 'someone');
const pw = withPairs([...EDITS.entries()]);
ok(pw.some(([k, v]) => k === 'LOID_OLD' && v === 'someone'),
   'saving LOID writes LOID_OLD too, since the OLD value wins');
EDITS.clear();

/* --- What does your router send (web/delivery.js) ------------------------- */
{
  const d = await import(join(root, 'web', 'delivery.js'));
  const { vlanChoice, vlanRisk, leavesOltRules, VLAN_SET } = state;
  const { invalidEdits } = await import(join(root, 'web', 'validate.js'));
  const only = (o) => JSON.stringify(Object.fromEntries(Object.entries(o).sort()));
  const LINE = {
    olt: { VLAN_CFG_TYPE: '0' },
    stick: { VLAN_CFG_TYPE: '1', VLAN_MANU_MODE: '1', VLAN_MANU_TAG_VID: '35', VLAN_MANU_TAG_PRI: '0' },
    router: { VLAN_CFG_TYPE: '1', VLAN_MANU_MODE: '0' },
    outer: { VLAN_CFG_TYPE: '1', VLAN_MANU_MODE: '0', VLAN_MANU_OUTER_VID: '4001', VLAN_MANU_TAG_PRI: '0', SVLAN_TPID_8100: '1' },
    both: { VLAN_CFG_TYPE: '1', VLAN_MANU_MODE: '1', VLAN_MANU_TAG_VID: '35', VLAN_MANU_OUTER_VID: '4001', VLAN_MANU_TAG_PRI: '0', SVLAN_TPID_8100: '1' },
  };
  const typed = { VLAN_MANU_TAG_VID: '35', VLAN_MANU_TAG_PRI: '0', VLAN_MANU_OUTER_VID: '4001' };
  const saved = (V, keys) => { const n = { ...V }; for (const [k, v] of keys) if (v === '') delete n[k]; else n[k] = v; return n; };

  /* Every choice from every other one, to the keys and back. */
  const wrong = [];
  for (const from of Object.keys(LINE)) {
    for (const to of Object.keys(LINE)) {
      const got = saved(LINE[from], d.choiceKeys(to, LINE[from], (k) => typed[k]));
      const want = LINE[to];
      if (vlanChoice(got) !== to || (to !== 'olt' && to !== 'router' && Object.keys(want).some((k) => (got[k] || '0') !== want[k]))) wrong.push([from, to, only(got)]);
      if (!['outer', 'both'].includes(to) && (got.VLAN_MANU_OUTER_VID || got.SVLAN_TPID_8100 === '1')) wrong.push([from, to, 'two tags left over', only(got)]);
      if (from === to && d.choiceKeys(to, LINE[from], (k) => typed[k]).size) wrong.push([from, 'writes when stored']);
    }
  }
  ok(!wrong.length, 'VLAN choice: every choice from every other one gives its keys, reads back as itself, and leaves no outer VLAN or TPID behind: ' + JSON.stringify(wrong));
  ok(only(Object.fromEntries(d.choiceKeys('outer', LINE.stick, (k) => ({ ...LINE.stick, ...typed })[k])))
     === '{"SVLAN_TPID_8100":"1","VLAN_MANU_MODE":"0","VLAN_MANU_OUTER_VID":"4001"}', 'VLAN choice: only the keys that differ are written');
  /* Values no choice writes. */
  ok(vlanChoice({}) === 'olt' && vlanChoice({ VLAN_CFG_TYPE: '7', VLAN_MANU_MODE: '1', VLAN_MANU_OUTER_VID: '9' }) === 'olt'
     && vlanChoice({ VLAN_CFG_TYPE: '1' }) === 'router' && vlanChoice({ VLAN_CFG_TYPE: '1', VLAN_MANU_MODE: '5' }) === 'router'
     && vlanChoice({ VLAN_CFG_TYPE: '1', VLAN_MANU_OUTER_VID: 'x' }) === 'outer', 'VLAN choice: any other stored value reads as the firmware reads it');
  ok(d.choiceKeys('stick', { VLAN_CFG_TYPE: '0', VLAN_MANU_TAG_PRI: '255' }, (k) => ({ VLAN_MANU_TAG_VID: '35', VLAN_MANU_TAG_PRI: '255' })[k]).get('VLAN_MANU_TAG_PRI') === '0',
     'VLAN choice: the factory priority 255 is stored as 0');
  ok(d.choiceKeys('olt', { VLAN_CFG_TYPE: '7' }).size === 0 && d.choiceKeys('olt', { ...LINE.router, SVLAN_TPID_8100: '1' }).has('SVLAN_TPID_8100') === false,
     'VLAN choice: a TPID set for the rules of the OLT is left alone');
  ok(['stick', 'router'].every((id) => d.choiceKeys(id, { VLAN_CFG_TYPE: '0', SVLAN_TPID_8100: '1' }, (k) => typed[k]).get('SVLAN_TPID_8100') === '0')
     && /restart the stick right after the save/.test(vlanRisk({ VLAN_CFG_TYPE: '0', SVLAN_TPID_8100: '1' }, { ...LINE.router, SVLAN_TPID_8100: '0' }, null)),
     'VLAN choice: the choices without an outer VLAN turn it off, and the warning asks for the restart');
  ok(vlanChoice({ VLAN_CFG_TYPE: '01', VLAN_MANU_MODE: '01', VLAN_MANU_TAG_VID: '0100', VLAN_MANU_TAG_PRI: '03' }) === 'stick'
     && d.choiceKeys('olt', { ...LINE.stick, VLAN_CFG_TYPE: '01' }).get('VLAN_CFG_TYPE') === '0'
     && d.choiceKeys('both', { ...LINE.stick, VLAN_MANU_TAG_PRI: '03' }, (k) => ({ ...typed, VLAN_MANU_TAG_PRI: '03' })[k]).get('VLAN_MANU_TAG_PRI') === '3',
     'VLAN choice: numbers stored with a leading zero read as the firmware reads them, and a priority 03 stays 3');
  ok(d.missingKey({ ...LINE.outer, SVLAN_TPID_8100: '0' })[0] === 'SVLAN_TPID_8100' && d.missingKey(LINE.outer) === null && d.missingKey(LINE.stick) === null
     && d.missingKey({ ...LINE.router, SVLAN_TPID_8100: '1' })[1] === '0' && d.missingKey({ ...LINE.olt, SVLAN_TPID_8100: '1' }) === null,
     'VLAN choice: two tags stored without the TPID, or one with it, say which key does not fit');

  /* What runs. The lines are those of `omcicli vlan`. */
  const said = (o) => 'vlan mode   1 (x)\nvlan type   1\n' + Object.entries(o).map(([k, v]) => k.padEnd(12) + v).join('\n') + '\n';
  const runs = (V, o) => d.inForce(d.parseVlan(said(o)), V);
  const TAG = { 'manual tag': 'applied: vid 35 pri 0', handling: 'stick tags: vid 35 added to untagged frames' };
  const NOTAG = { 'manual tag': 'not applied (needs type 1, mode 1, a vid and a pri)' };
  const OLT = { ...NOTAG, handling: 'OLT rules: class 171' };
  const PASS = { ...NOTAG, handling: 'transparent: no tag added or removed, the router tags' };
  const UP = { 'svlan tpid': '0x8100 (SVLAN_TPID_8100)' };
  ok(runs(LINE.stick, TAG).ok === true && /adds VLAN 35 with priority 0/.test(runs(LINE.stick, TAG).text)
     && runs(LINE.olt, OLT).ok === true && runs(LINE.router, PASS).ok === true, 'in force: the three choices with one tag or none');
  ok(runs({ ...LINE.outer, VLAN_MANU_TAG_PRI: '3' }, { ...PASS, ...UP, 'outer tag': 'applied: vid 4001 pri 3, in front of the router tag' }).text === 'The stick adds VLAN 4001 around the tag of the router, with priority 3.'
     && runs(LINE.both, { ...TAG, ...UP, 'outer tag': 'applied: vid 4001 pri 0, in front of vid 35' }).text === 'The stick adds VLAN 4001 around VLAN 35, both with priority 0.',
     'in force: the two choices with an outer VLAN');
  const no = (V, why, o = TAG) => runs(V, { ...o, 'outer tag': 'VLAN_MANU_OUTER_VID not applied: ' + why });
  const TPIDWHY = 'the switch S-VLAN TPID is not 0x8100 (SVLAN_TPID_8100=1 and a reboot)';
  ok(no(LINE.both, TPIDWHY).ok === false && /has to restart first/.test(no(LINE.both, TPIDWHY).text) && /Meanwhile: the stick adds VLAN 35/.test(no(LINE.both, TPIDWHY).text)
     && /SVLAN_TPID_8100 is off/.test(no({ ...LINE.both, SVLAN_TPID_8100: '0' }, TPIDWHY).text), 'in force: an outer VLAN that waits for the restart, or for its key, says which');
  ok(/no service on VLAN 4001/.test(no(LINE.both, 'no service of the line carries it (the class 84 VLAN filters)').text)
     && /not added: a reason of a later firmware\./.test(no(LINE.both, 'a reason of a later firmware').text), 'in force: the reason of omcid is told, one this page does not know as it is');
  {
    const f = no(LINE.both, 'no GEM port of its service takes VLAN_MANU_TAG_PRI, or the rule was refused; no frame of it passes');
    ok(f.ok === false && /Nothing passes\.$/.test(f.text), 'in force: a refused outer rule says nothing passes, and names no tag that runs meanwhile: ' + f.text);
  }
  ok(runs(LINE.stick, { ...TAG, eapol: 'untagged both ways (VLAN_EAPOL_UNTAGGED)', 'not applied': 'VLAN_EAPOL_UNTAGGED (apply.sh omci)' }).ok === true
     && /yet: VLAN_MANU_TAG_VID\./.test(runs(LINE.stick, { ...TAG, 'not applied': 'VLAN_MANU_TAG_VID,VLAN_EAPOL_UNTAGGED (apply.sh omci)' }).text),
     'in force: the EAPOL key that waits does not put the choice out of force');
  /* An apply that failed: the last answer is about the numbers before the save. */
  const OUT = { ...TAG, ...UP, 'outer tag': 'applied: vid 4001 pri 0, in front of vid 35' };
  ok(runs(LINE.both, OUT).ok === true && runs({ ...LINE.both, VLAN_MANU_OUTER_VID: '04001', VLAN_MANU_TAG_PRI: '255' }, OUT).ok === true
     && [{ VLAN_MANU_OUTER_VID: '4002' }, { VLAN_MANU_TAG_VID: '36' }, { VLAN_MANU_TAG_PRI: '3' }, { VLAN_MANU_MODE: '0' }]
       .every((o) => runs({ ...LINE.both, ...o }, OUT).ok === false) && runs({ ...LINE.stick, VLAN_MANU_TAG_PRI: '3' }, TAG).ok === false,
     'in force: another outer VLAN, inner VLAN or priority than the one that runs is not in force');
  ok(runs(LINE.stick, { ...TAG, 'not applied': 'VLAN_MANU_TAG_VID (apply.sh omci)' }).ok === false
     && runs({ ...LINE.stick, VLAN_MANU_TAG_VID: '36' }, TAG).ok === false && runs(LINE.olt, TAG).ok === false && runs(LINE.router, OLT).ok === false
     && runs({ ...LINE.stick, VLAN_MANU_TAG_VID: '' }, PASS).ok === false, 'in force: a stored value the stick does not run is not called in force');
  ok(runs(LINE.stick, { ...TAG, ...UP }).ok === false && ['stick', 'router'].every((id) => {
    const f = runs({ ...LINE[id], SVLAN_TPID_8100: '1' }, { ...(id === 'stick' ? TAG : PASS), ...UP });
    return f.ok === false && /on with no outer VLAN/.test(f.text);
  }) && runs({ ...LINE.olt, SVLAN_TPID_8100: '1' }, { ...OLT, ...UP }).ok === true,
     'in force: a stick started for two tags with one tag set drops what comes down, but for the rules of the OLT');
  ok(d.inForce(d.parseVlan('unknown command\n'), LINE.stick).ok === null && runs(LINE.olt, {}).ok === null && runs(LINE.stick, {}).ok === null && runs(LINE.outer, PASS).ok === null,
     'in force: a firmware that does not say is not known, neither yes nor no');

  /* The VLANs of the OLT, only with proof. */
  const { parseOmci } = await import(join(root, 'web', 'omci.js'));
  const table = (rows) => ({ ok: true, raw: 'x', ...parseOmci('XXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX\nX\nXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX\n'
    + rows.map((r) => '=================================\n' + r.join('\n') + '\n=================================\n').join('') + rows.length + ' rows\n') });
  const port = (id, type) => ['EntityID: 0x000' + id, 'TPType: ' + type, 'TPPointer: 0x0101'];
  const filt = (id, vid, op = '0x10', n = 1) => ['EntityID: 0x000' + id, `FilterTbl[0]: PRI 0,CFI 0, VID ${vid}`, 'FwdOp:  ' + op, 'NumOfEntries: ' + n];
  const PORTS = [port(1, 1), port(4, 3), port(5, 5), port(6, 6)];
  const vids = (p, f, V = {}) => JSON.stringify(d.onlyVids(table(p), table(f), V));
  ok(vids(PORTS, [filt(4, 35), filt(5, 4001)]) === '[35,4001]', 'services: a full filter on every GEM port proves the VLANs');
  ok(vids(PORTS, [filt(4, 35)]) === 'null' && vids(PORTS, [filt(4, 35), filt(5, 4001, '0x0f')]) === 'null'
     && vids(PORTS, [filt(4, 35), filt(5, 4001, '0x10', 2)]) === 'null' && vids([...PORTS, port(7, 9)], [filt(4, 35), filt(5, 4001)]) === 'null'
     && vids(PORTS, [filt(4, 35), filt(5, 4001)], { RTK_DEVINFO_SPECVER: '0x1102:0x00' }) === 'null' && vids([port(1, 1)], []) === 'null'
     && d.onlyVids({ ok: false, instances: [] }, table([]), {}) === null && d.onlyVids(null, null, {}) === null,
     'services: a port without filter, a code that passes more, a list cut short, an unknown port or no answer prove nothing');

  /* After a change. */
  const way = (w) => d.sinceText({ T: { way: w }, off: false });
  ok(d.sinceText(null) === '' && /waiting for your router to send/.test(d.sinceText({ T: null })) && /waiting/.test(way({ way: 'measuring', asks: 0, sawIn: false }))
     && /waiting/.test(way({ way: 'quiet', asks: 0, sawIn: false })), 'since the change: a silent router is waited for');
  ok(/sends\. No answer yet/.test(way({ way: 'measuring', asks: 4, sawIn: false })) && /answers come back/.test(way({ way: 'both', asks: 0, sawIn: true, outUcast: 5, start: 0, asked: 5 }))
     && /nothing comes back/.test(way({ way: 'unanswered', asks: 40, sawIn: false })) && /not registered/.test(d.sinceText({ off: true })),
     'since the change: sent, answered, not answered, and off the line');

  {
    /* Polls of 15 s: [unicast in, broadcast out] of each. The host port hands on all that comes in. */
    const { trackLink } = await import(join(root, 'web', 'linkcheck.js'));
    const follow = (polls, asked = 0) => {
      let T = null; const c = { in: 0, out: 0 }; const said = [];
      polls.forEach(([i, o], n) => {
        c.in += i; c.out += o;
        T = trackLink(T, { facts: { state: 'O5' }, st: {}, at: 1e6 + n * 15000, ports: {
          0: { ifInBroadcastPkts: n * asked },
          2: { ifInOctets: c.in * 100, ifOutOctets: c.out * 100, ifInUcastPkts: c.in, ifOutBroadcastPkts: c.out, ifOutUcastPkts: 0,
            ifOutMulticastPkts: 0, dot1dTpPortInDiscards: 0, ifInMulticastPkts: 0, ifInBroadcastPkts: 0 } } }).T;
        said.push(d.sinceText({ T, off: false }));
      });
      return said;
    };
    const idle = follow(Array.from({ length: 20 }, (_, n) => [n % 3 ? 0 : 1, 0]));
    ok(idle.every((t) => /waiting for your router to send/.test(t)), 'since the change: unicast the OLT sends by itself is no answer to a router that sent nothing: ' + idle.at(-1));
    const shut = follow(Array.from({ length: 20 }, () => [0, 0]), 1);
    ok(/waiting/.test(shut[2]) && /the stick lets none of it out/.test(shut.at(-1)), 'since the change: a router that sends what the choice does not pass is not waited for: ' + shut.at(-1));
    const slow = follow(Array.from({ length: 40 }, (_, n) => [0, n % 5 === 1 ? 1 : 0]));
    ok(/sends little, and nothing has come back yet/.test(slow.at(-1)), 'since the change: a router that asks once a minute is not told to wait three minutes for ever: ' + slow.at(-1));
  }

  /* The warnings before a save. */
  const enter = vlanRisk(LINE.olt, LINE.outer, null);
  ok(/rules of the OLT stop/.test(enter) && /VLAN 4001 around the VLAN the router sends/.test(enter) && /needs a restart/.test(enter) && /passes as is/.test(enter)
     && /every other service of the line stops/.test(enter) && /IGMP snooping/.test(enter) && /untagged address only/.test(enter)
     && /untagged address only/.test(vlanRisk(LINE.olt, LINE.both, null)) && !/real line|one line/.test(enter + vlanRisk(LINE.olt, LINE.both, null)),
     'vlanRisk: an outer VLAN from the rules of the OLT says all it stops, and the restart');
  ok(leavesOltRules(LINE.olt, LINE.outer) && leavesOltRules(LINE.olt, LINE.both) && !leavesOltRules(LINE.stick, LINE.both),
     'vlanRisk: two tags after the rules of the OLT are compared with them');
  ok(/around VLAN 35: the router has to send untagged frames/.test(vlanRisk(LINE.stick, LINE.both)) && /adds VLAN 35 alone/.test(vlanRisk(LINE.stick, LINE.both))
     && !/restart/.test(vlanRisk({ ...LINE.stick, SVLAN_TPID_8100: '1' }, LINE.both)), 'vlanRisk: both VLANs, with no restart where the stick has the TPID already');
  const leave = vlanRisk(LINE.both, { ...LINE.stick, SVLAN_TPID_8100: '0' });
  ok(/stops adding the outer VLAN 4001 at once\. Restart it right after the save/.test(leave), 'vlanRisk: leaving two tags asks for the restart');
  ok(/adds VLAN 4002 around VLAN 35 from now on/.test(vlanRisk(LINE.both, { ...LINE.both, VLAN_MANU_OUTER_VID: '4002' }))
     && vlanRisk(LINE.both, { ...LINE.both, VLAN_MANU_TAG_PRI: '3' }) === null && vlanRisk(LINE.both, LINE.both) === null, 'vlanRisk: another outer VLAN is named, another priority asks nothing');

  const mgmt = (from, to, m) => /also the management VLAN/.test(vlanRisk({ ...from, MGMT_VLAN: m }, { ...to, MGMT_VLAN: m }) || '');
  ok(mgmt(LINE.olt, LINE.stick, '35') && mgmt(LINE.router, LINE.outer, '4001') && mgmt(LINE.router, LINE.both, '4001') && mgmt(LINE.router, LINE.both, '35')
     && !mgmt(LINE.olt, LINE.stick, '36') && !mgmt(LINE.olt, LINE.stick, '0') && !mgmt(LINE.both, LINE.stick, '35') && !mgmt(LINE.stick, LINE.router, '35')
     && !mgmt(LINE.router, LINE.router, '4001'), 'vlanRisk: a VLAN that is also the management VLAN is said for either tag, when it starts');

  /* The card. */
  const keepV = S.VALUES; const keepF = S.FW;
  const nodes = (re, f) => { const out = []; walk(doc.querySelector('#set-vlan'), (x) => { if (f(x)) out.push(x); }); return out; };
  const radio = (id) => nodes(0, (x) => x.type === 'radio' && x.value === id)[0];
  const names = () => rowsOf('#set-vlan').map((r) => r.dataset.name).filter((n) => VLAN_SET.includes(n)).join();
  const drawn = () => nodes(0, (x) => x.getAttribute && x.getAttribute('role') === 'img').map((x) => x.getAttribute('aria-label'));
  const draw = (V, fw = {}) => { EDITS.clear(); S.VLAN_PICK = null; S.VALUES = { ...Object.fromEntries(Object.entries(keepV).filter(([k]) => !VLAN_SET.includes(k))), ...V }; S.FW = { ...keepF, outer_vid: true, ...fw }; renderAll(); };
  draw(LINE.stick);
  ok(names() === 'VLAN_MANU_TAG_VID,VLAN_MANU_TAG_PRI,SVLAN_TPID_8100' && radio('stick').checked, 'VLAN choice: the stored one is picked, with its own numbers');
  radio('both').onchange();
  ok(names() === 'VLAN_MANU_OUTER_VID,VLAN_MANU_TAG_VID,VLAN_MANU_TAG_PRI' && EDITS.get('SVLAN_TPID_8100') === '1' && radio('both').checked,
     'VLAN choice: both VLANs show the three numbers and stage the TPID');
  ok(invalidEdits().some(([k, w]) => k === 'VLAN_MANU_OUTER_VID' && /type the outer VLAN/.test(w)), 'VLAN choice: Save asks for the outer VLAN still to be typed');
  EDITS.set('VLAN_MANU_OUTER_VID', '35');
  ok(invalidEdits().some(([k, w]) => k === 'VLAN_MANU_OUTER_VID' && /has to differ/.test(w)), 'VLAN choice: Save refuses two VLANs with one number');
  EDITS.set('VLAN_MANU_OUTER_VID', '4001');
  doc.dispatchEvent(new Event('edits-changed'));
  ok(!invalidEdits().length && drawn().some((t) => /VLAN 4001 outside VLAN 35/.test(t)), 'VLAN choice: and the drawing says both VLANs for a screen reader as they are typed: ' + drawn().join(' / '));
  ok(/Works only after a restart/.test(allText('#set-vlan')) && /every other service of the line stops/.test(allText('#set-vlan')) && /untagged address only/.test(allText('#set-vlan'))
     && allText('#set-vlan').split('Experimental.').length === 3 && !/works on one line|on a real line/.test(allText('#set-vlan')), 'VLAN choice: the cost and what stops are on the page before the save');
  radio('olt').onchange(); radio('outer').onchange();
  ok(EDITS.get('VLAN_MANU_OUTER_VID') === '4001', 'VLAN choice: a number typed is there again after a look at another choice');
  radio('stick').onchange();
  ok(EDITS.size === 0, 'VLAN choice: back at the stored choice nothing is pending');
  draw(LINE.stick, { outer_vid: false });
  ok(radio('outer').disabled && radio('both').disabled && !radio('router').disabled && /This firmware has no setting for it/.test(allText('#set-vlan')),
     'VLAN choice: a firmware without the key shows the two choices off, with the reason');
  draw({ ...LINE.both, SVLAN_TPID_8100: '0' });
  ok(/SVLAN_TPID_8100 is off/.test(allText('#set-vlan')) && EDITS.size === 0, 'VLAN choice: a mixed set of keys is shown as it is, nothing staged by itself');
  nodes(0, (x) => x.tagName === 'button' && textOf(x) === 'Turn it on')[0].onclick();
  ok(EDITS.get('SVLAN_TPID_8100') === '1' && EDITS.size === 1, 'VLAN choice: and the missing key is one press away');

  /* The factory store holds VLAN 65535, which is no edit when the choice is made. */
  draw({ VLAN_CFG_TYPE: '0', VLAN_MANU_MODE: '0', VLAN_MANU_TAG_VID: '65535', VLAN_MANU_TAG_PRI: '255' });
  radio('stick').onchange();
  ok(invalidEdits().some(([k, w]) => k === 'VLAN_MANU_TAG_VID' && /1 to 4094/.test(w)), 'VLAN choice: the factory VLAN 65535 is not saved as the VLAN of the line');
  EDITS.set('VLAN_MANU_TAG_VID', '35');
  ok(!invalidEdits().length, 'VLAN choice: and a VLAN typed over it is');
  draw({ ...LINE.outer, VLAN_MANU_OUTER_VID: '4095' });
  EDITS.set('VLAN_MANU_TAG_PRI', '3');
  ok(invalidEdits().some(([k]) => k === 'VLAN_MANU_OUTER_VID'), 'VLAN choice: an outer VLAN stored by hand that the firmware ignores is asked for');

  draw(LINE.stick);
  radio('both').onchange();
  ok(/Not ready to save: type the outer VLAN/.test(allText('#set-vlan')), 'VLAN choice: why Save is off is on the page, not only in its tooltip');
  EDITS.set('VLAN_MANU_OUTER_VID', '4001');
  doc.dispatchEvent(new Event('edits-changed'));
  ok(!nodes(0, (x) => !x.hidden && /Not ready to save/.test(x.textContent) && !x.children.length).length, 'VLAN choice: and it goes once the number is typed');

  /* SVLAN_TPID_8100 on its own row, and stored with one tag. */
  draw(LINE.stick);
  EDITS.set('SVLAN_TPID_8100', '1');
  doc.dispatchEvent(new Event('edits-changed'));
  ok(/After the next restart the stick drops everything/.test(allText('#set-vlan')) && !/until then it still works for two tags/.test(allText('#set-vlan'))
     && /goes on: after the next restart/.test(vlanRisk(LINE.stick, { ...LINE.stick, SVLAN_TPID_8100: '1' })),
     'VLAN choice: turning the TPID on with one tag says what it stops, not to restart');
  draw({ ...LINE.stick, SVLAN_TPID_8100: '1' });
  nodes(0, (x) => x.tagName === 'button' && textOf(x) === 'Turn it off')[0].onclick();
  ok(EDITS.get('SVLAN_TPID_8100') === '0', 'VLAN choice: stored with one tag it is one press to turn off');

  /* Two tags with the router adding the inner one: the priority is editable,
     and the VLANs of the OLT are offered for the outer number. */
  {
    const keep84 = OMCI['84'];
    OMCI['84'] = readFileSync(join(root, 'scripts', 'fixtures', 'omci', '84-VlanTagFilterData.txt'), 'utf8');
    d.forgetFilterVids();
    draw(LINE.outer);
    await new Promise((r) => setTimeout(r, 5));
    const by = Object.fromEntries(rowsOf('#set-vlan').map((r) => [r.dataset.name, textOf(r)]));
    ok(names() === 'VLAN_MANU_OUTER_VID,VLAN_MANU_TAG_PRI' && !/Not editable/.test(by.VLAN_MANU_TAG_PRI), 'VLAN choice: the outer VLAN has its number and its priority, both editable');
    ok(/The OLT allows VLAN/.test(by.VLAN_MANU_OUTER_VID), 'VLAN choice: the filters of the OLT are offered for the outer VLAN');
    OMCI['84'] = keep84;
    d.forgetFilterVids();
  }

  /* A saved change starts the count again, an apply of anything else does not. */
  draw(LINE.stick);
  const poll = () => d.vlanPoll({ facts: { state: 'O5' }, st: {}, ports: [], at: Date.now() });
  poll();
  /* The tests before this one applied other values. */
  doc.dispatchEvent(new Event('omci-applied'));
  const sinceNow = () => (/Since the change[^.]*/.exec(allText('#set-vlan')) || [''])[0];
  const wasSince = sinceNow();
  doc.dispatchEvent(new Event('omci-applied'));
  ok(sinceNow() === wasSince, 'since the change: an apply that leaves the VLAN alone starts nothing');
  S.VALUES = { ...S.VALUES, VLAN_MANU_TAG_VID: '36' };
  doc.dispatchEvent(new Event('omci-applied'));
  ok(/Since the change: waiting for your router to send/.test(allText('#set-vlan')), 'since the change: a new VLAN waits for the router');
  await new Promise((r) => setTimeout(r, 5));

  /* After a restart: the first answers are from before the OLT set up the line. */
  {
    const keep = { vlan: OMCI.vlan, 47: OMCI['47'], 84: OMCI['84'] };
    const settle = () => new Promise((r) => setTimeout(r, 20));
    const head = 'XXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX\nX\nXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX\n';
    const dump = (rows) => head + rows.map((r) => '=================================\n' + r.join('\n') + '\n=================================\n').join('') + rows.length + ' rows\n';
    const at = (s) => d.vlanPoll({ facts: { state: 'O5' }, st: { in_state_s: String(s) }, ports: [], at: Date.now() });
    const none = () => /set up no service on VLAN 4001\. It has VLAN 35\./.test(allText('#set-vlan'));
    OMCI.vlan = said({ ...TAG, ...UP, 'outer tag': 'VLAN_MANU_OUTER_VID not applied: the OLT has set up no service yet' });
    OMCI['47'] = dump([port(1, 1), port(4, 3)]);
    OMCI['84'] = dump([filt(4, 35)]);
    d.forgetFilterVids();
    draw({ ...LINE.both, RTK_DEVINFO_SPECVER: '' });
    d.vlanPoll({ facts: { state: 'O2' }, st: {}, ports: [], at: Date.now() });
    await d.showVlan();
    ok(/has set up no service yet/.test(allText('#set-vlan')), 'after a restart: the first answer is shown');
    at(5);
    await settle();
    ok(!none(), 'after a restart: a MIB read while the OLT writes it proves no missing service');
    OMCI.vlan = said({ ...TAG, ...UP, 'outer tag': 'applied: vid 4001 pri 0, in front of vid 35' });
    at(20);
    await settle();
    ok(/The saved choice is in force/.test(allText('#set-vlan')), 'after a restart: and it is asked again with the poll until the OLT has set up the line');
    at(65);
    await settle();
    ok(none(), 'after a restart: a line in O5 for a minute does prove it');
    S.VALUES.RTK_DEVINFO_SPECVER = '0x0004:0x00';
    doc.dispatchEvent(new Event('edits-changed'));
    ok(!none(), 'services: an override saved after the read takes the proof away');
    for (const [k, v] of Object.entries(keep)) if (v === undefined) delete OMCI[k]; else OMCI[k] = v;
    d.forgetFilterVids();
  }
  S.VALUES = keepV; S.FW = keepF; EDITS.clear(); S.VLAN_PICK = null; d.forgetFilterVids();
  renderAll();
}

/* The VLAN keys are LIVE, so a value that stops the traffic is asked about
   before the save, not after it: the ONU stays in O5 and nothing else would
   say so. */
{
  const { vlanRisk } = state;
  const base = { VLAN_CFG_TYPE: '1', VLAN_MANU_MODE: '1', VLAN_MANU_TAG_VID: '11', VLAN_MANU_TAG_PRI: '0' };
  ok(/stops tagging VLAN 11/.test(vlanRisk(base, { ...base, VLAN_MANU_MODE: '0' }) || ''),
     'vlanRisk: router tags stops the stick tagging VLAN 11');
  ok(/stops tagging VLAN 11/.test(vlanRisk(base, { ...base, VLAN_CFG_TYPE: '0' }) || ''),
     'vlanRisk: config mode 0 does the same');
  ok(/VLAN 12 instead of 11/.test(vlanRisk(base, { ...base, VLAN_MANU_TAG_VID: '12' }) || ''),
     'vlanRisk: another VLAN ID says which one replaces which');
  ok(/starts tagging untagged frames with VLAN 11.*remove the VLAN from its WAN/.test(
       vlanRisk({ ...base, VLAN_MANU_MODE: '0' }, base) || ''),
     'vlanRisk: turning tagging on names the VLAN, and what to do on a router that tags');
  ok(vlanRisk(base, { ...base, VLAN_MANU_TAG_PRI: '3' }) === null && vlanRisk(base, base) === null,
     'vlanRisk: a priority change, or no change, asks nothing');

  /* From the rules of the OLT to router tags. The rows have the keys of
     `omcli services`; the VLAN ids are made up. */
  const olt = { ...base, VLAN_CFG_TYPE: '0' };
  const router = { ...base, VLAN_MANU_MODE: '0' };
  const { parseServices } = await import(join(root, 'web', 'services.js'));
  const rule = (o) => 'service ' + Object.entries({ id: 1, state: 'live', dir: 1, kind: 'forward', outer_action: 'pass', inner_action: 'pass',
    wan_outer: 'none', wan_inner: 'none', pon_outer: 'none', pon_inner: 'none', ...o }).map(([k, v]) => k + '=' + v).join(' ');
  const change = (...rows) => vlanRisk(olt, router, parseServices([...rows, 'summary live=1 pending=0 dry_run=0 rebuild_pending=0'].join('\n')));
  const PUSH = rule({ inner_action: 'push', pon_inner: 100 });
  ok(/put VLAN 100 on the fibre/.test(change(PUSH)) && /router may now need the VLAN used on the fibre/.test(change(PUSH)),
     'vlanRisk: router tags after a rule of the OLT that tagged names the VLAN on the fibre');
  ok(/put VLAN 200 on the fibre/.test(change(rule({ wan_inner: 10, pon_inner: 200, inner_action: 'change' }))),
     'vlanRisk: a rule that rewrote the tag names the VLAN on the fibre, not the one of the router');
  ok(/VLAN 30 outside VLAN 40 on the fibre/.test(change(rule({ outer_action: 'push', inner_action: 'push', pon_outer: 30, pon_inner: 40 }))),
     'vlanRisk: two tags are named as two');
  ok(change(rule({ wan_inner: 10, pon_inner: 10 }), rule({ dir: 3, wan_outer: '?', pon_outer: '?', wan_inner: 20, pon_inner: 20 }), rule({})) === null,
     'vlanRisk: rules that change no tag lose nothing, so nothing is said');
  ok(change(rule({ wan_inner: 10, pon_inner: 10 }), rule({ dir: 2, wan_inner: 'none', pon_inner: 300, inner_action: 'pop' }),
            rule({ state: 'pending', pon_inner: '?' }), rule({ kind: 'drop', pon_inner: 400 })) === null,
     'vlanRisk: only live upstream forward rules say what the router must tag');
  {
    const POP = rule({ wan_inner: 10, inner_action: 'pop' });
    ok(/take VLAN 10 off/.test(change(POP)) && /stops? tagging/.test(change(POP)) && !/on the fibre, so/.test(change(POP)),
       'vlanRisk: a rule that takes the tag off names the VLAN the router must stop tagging');
    const both = change(POP, PUSH);
    ok(/take VLAN 10 off/.test(both) && /put VLAN 100 on the fibre/.test(both), 'vlanRisk: a line with both kinds of rule names both');
    ok(/take a VLAN tag off/.test(change(rule({ wan_inner: 'tagged', inner_action: 'pop' }))),
       'vlanRisk: a tag taken off without its VLAN in the row is told without a number');
    const blind = { wan_outer: '?', pon_outer: '?' };
    const t = change(rule({ ...blind, wan_inner: 10, inner_action: 'pop' }));
    ok(/take VLAN 10 off/.test(t) && /stop tagging/.test(t) && !/added or changed/.test(t),
       'vlanRisk: also when the row does not know the outer tag');
    ok(/put VLAN 100 on the fibre/.test(change(rule({ ...blind, wan_inner: 10, pon_inner: 100, inner_action: 'change' }))),
       'vlanRisk: and so is a tag that is rewritten');
    ok(/added or changed/.test(change(rule({ ...blind, outer_action: 'push', wan_inner: 10, inner_action: 'pop' }))),
       'vlanRisk: an unknown outer tag that the rule adds is not left out');
  }
  for (const [what, t] of [['no answer', vlanRisk(olt, router, null)], ['no rule', change()],
                           ['a VLAN the row does not say', change(rule({ inner_action: 'push', pon_inner: '?' }))]]) {
    ok(/If they added or changed the VLAN/.test(t) && !/put VLAN/.test(t), 'vlanRisk: ' + what + ' warns without naming a VLAN');
  }
  ok(/rules of the OLT apply again/.test(vlanRisk(router, olt)) && !/stops tagging VLAN/.test(vlanRisk(router, olt))
     && /stops tagging VLAN 11\. The VLAN rules of the OLT apply again/.test(vlanRisk(base, olt)) && !/as the router sends them/.test(vlanRisk(base, olt)),
     'vlanRisk: back to the rules of the OLT says that they decide');
  ok(vlanRisk(router, { ...router, VLAN_MANU_TAG_PRI: '1' }) === null && vlanRisk(olt, { ...olt, VLAN_MANU_TAG_PRI: '1' }) === null,
     'vlanRisk: nothing while the router, or the OLT, already decides');

  const { save, refreshSaveBar, followUp, applyOmci } = await import(join(root, 'web', 'save.js'));
  const realFetch = globalThis.fetch;
  const posts = [];
  globalThis.fetch = async (path, opts) => {
    if (opts && opts.method === 'POST') posts.push([String(path), String(opts.body)]);
    return realFetch(path, opts);
  };
  const asked = [];
  globalThis.confirm = (t) => { asked.push(t); return false; };
  EDITS.set('VLAN_MANU_MODE', '0');
  refreshSaveBar();
  await save();
  ok(asked.length === 1 && /stops tagging VLAN 1\b/.test(asked[0]) && /^\u25AE Live/.test(asked[0]),
     'save: router tags asks first, as a Live change that stops the tagging');
  ok(posts.length === 0 && /Not saved/.test(textOf(doc.querySelector('#saveout')))
     && doc.querySelector('#saveout-wrap').hidden === false && doc.querySelector('#savebar').hidden === false,
     'save: declined, nothing is written, and the bar shows that it was not saved');
  globalThis.confirm = (t) => { asked.push(t); return true; };
  await save();
  ok(posts.some(([p, b]) => p === '/api/config' && /VLAN_MANU_MODE=0/.test(b)),
     'save: accepted, the change is written');
  EDITS.clear();
  {
    const keepV = S.VALUES;
    const keepS = OMCI.services;
    S.VALUES = { ...S.VALUES, VLAN_CFG_TYPE: '0', VLAN_MANU_MODE: '0' };
    OMCI.services = PUSH + '\nsummary live=1 pending=0 dry_run=0 rebuild_pending=0\n';
    globalThis.confirm = (t) => { asked.push(t); return false; };
    asked.length = 0; posts.length = 0;
    EDITS.set('VLAN_CFG_TYPE', '1');
    refreshSaveBar();
    await save();
    ok(asked.length === 1 && /put VLAN 100 on the fibre/.test(asked[0]) && posts.length === 0,
       'save: leaving the rules of the OLT asks first, with the VLAN they used on the fibre');
    ok(doc.querySelector('#save').disabled === false, 'save: and Save is on again after that');
    asked.length = 0;
    for (const [k, v] of [['VLAN_MANU_OUTER_VID', '4001'], ['SVLAN_TPID_8100', '1']]) EDITS.set(k, v);
    await save();
    ok(asked.length === 1 && /They put VLAN 100 on the fibre/.test(asked[0]) && /Reboot/.test(asked[0].split('\n')[0]) && posts.length === 0,
       'save: an outer VLAN from the rules of the OLT asks as a change that needs a reboot, with the VLAN they used: ' + asked[0]);
    EDITS.clear();
    S.VALUES = keepV; OMCI.services = keepS;
  }

  /* A refused key is named by its label and links to its field. */
  {
    const json = (v) => ({ ok: true, status: 200, json: async () => v });
    globalThis.fetch = async (path, opts) => {
      if (String(path) === '/api/config' && opts && opts.method === 'POST')
        return json({ results: [{ name: 'NTP_SERVER', ok: false, error: 'not a host name' }, { name: 'LOID_OLD', ok: false, error: 'too long' },
          { name: 'NOT_A_KEY', ok: false, error: 'unknown' }], needs: [], apply: 'none' });
      if (String(path) === '/api/values') return json(S.VALUES);
      return realFetch(path, opts);
    };
    const keep = [S.SETTINGS, location.hash];
    S.SETTINGS = Object.fromEntries(SETT.map((r) => [r.name, r]));
    const out = doc.querySelector('#saveout');
    out.textContent = '';
    EDITS.set('NTP_SERVER', 'x');
    await save();
    const links = [];
    const find = (n) => { if (n.tagName === 'a') links.push(n); for (const c of n.children || []) find(c); };
    find(out);
    const label = (k) => (META.find((m) => m.name === k) || {}).label;
    ok(links.length === 2 && links[0].textContent === label('NTP_SERVER') && links[0].href === '#config/NTP_SERVER'
       && textOf(out).includes(label('NTP_SERVER') + ': not a host name'),
       'save failed: named by its label, with a link to the field: ' + textOf(out));
    ok(links[1] && links[1].href === '#config/LOID' && links[1].textContent === label('LOID'), 'save failed: a paired key links to the one that is edited');
    ok(textOf(out).includes('NOT_A_KEY: unknown'), 'save failed: a name without a field stays as it is');
    doc.querySelector('#filter').value = 'stale';
    location.hash = '#status';
    links[0].onclick();
    ok(doc.querySelector('#filter').value === 'stale', 'save failed: another address is left to the link');
    location.hash = '#config/NTP_SERVER';
    const qs = doc.querySelector;
    let focused = 0;
    const row = Object.assign(doc.createElement('div'), { closest: () => null, scrollIntoView: () => {}, querySelector: () => ({ focus: () => { focused++; } }) });
    doc.querySelector = (s) => (s === '.sub:not([hidden]) .setting[data-name="NTP_SERVER"]' ? row : qs(s));
    links[0].onclick();
    doc.querySelector = qs;
    ok(doc.querySelector('#filter').value === '' && focused === 1, 'save failed: the address already there still shows the field, with the focus');
    [S.SETTINGS, location.hash] = keep;
    out.textContent = '';
    EDITS.clear();
  }

  /* What a save answered stays in the bar after the written edits have left
     the count: an Apply now or Reboot there is the rest of the save. */
  {
    const json = (v) => ({ ok: true, status: 200, json: async () => v });
    globalThis.fetch = async (path, opts) => {
      if (String(path) === '/api/config' && opts && opts.method === 'POST')
        return json({ results: [{ name: 'VLAN_MANU_TAG_PRI', ok: true, value: '3' }], needs: [], apply: 'reboot' });
      if (String(path) === '/api/values') return json({ ...S.VALUES, VLAN_MANU_TAG_PRI: '3' });
      return realFetch(path, opts);
    };
    const keepValues = S.VALUES, keepSettings = S.SETTINGS;
    S.SETTINGS = {};   /* a stock-based image: the reboot is said in the bar */
    EDITS.set('VLAN_MANU_TAG_PRI', '3');
    await save();
    ok(EDITS.size === 0 && doc.querySelector('#savebar').hidden === false
       && doc.querySelector('#savebar-in').hidden === true && doc.querySelector('#saveout-wrap').hidden === false
       && /read at boot/.test(textOf(doc.querySelector('#saveout'))),
       'save: with every edit written, the bar stays for what the save answered');
    await doc.querySelector('#saveout-dismiss').onclick();
    ok(doc.querySelector('#savebar').hidden === true && textOf(doc.querySelector('#saveout')) === '',
       'save: Dismiss clears what the save answered, and the bar goes');

    /* Dismiss waits for a request whose answer goes into the bar: hidden
       there, a refused reboot was seen only as a stale line later. */
    let release;
    const held = new Promise((r) => { release = r; });
    globalThis.fetch = async (path, opts) => {
      if (String(path) === '/api/config' && opts && opts.method === 'POST') {
        await held;
        return json({ results: [{ name: 'VLAN_MANU_TAG_PRI', ok: true, value: '3' }], needs: [], apply: 'reboot' });
      }
      if (String(path) === '/api/values') return json({ ...S.VALUES, VLAN_MANU_TAG_PRI: '3' });
      return realFetch(path, opts);
    };
    { const d = doc.createElement('div'); d.textContent = 'an answer from before'; doc.querySelector('#saveout').append(d); }
    EDITS.set('VLAN_MANU_TAG_PRI', '3');
    const running = save();
    { const d = doc.createElement('div'); d.textContent = 'still running'; doc.querySelector('#saveout').append(d); }
    refreshSaveBar();
    ok(doc.querySelector('#saveout-dismiss').disabled === true,
       'save: while a request runs, Dismiss is disabled');
    await doc.querySelector('#saveout-dismiss').onclick();
    ok(/still running/.test(textOf(doc.querySelector('#saveout'))),
       'save: and a click on it then hides nothing');
    release();
    await running;
    ok(doc.querySelector('#saveout-dismiss').disabled === false && doc.querySelector('#saveout-wrap').hidden === false
       && /read at boot/.test(textOf(doc.querySelector('#saveout'))),
       'save: once it is answered, Dismiss works again and the answer is in view');
    await doc.querySelector('#saveout-dismiss').onclick();
    S.VALUES = keepValues; S.SETTINGS = keepSettings;
  }

  /* The early ways out of a save say why in the bar: the message used to go
     into a hidden #saveout, so Save did nothing anyone could see. */
  {
    const keepConfirm = globalThis.confirm;
    globalThis.confirm = () => true;
    EDITS.set('GPON_PLOAM_FORMAT', '1');
    refreshSaveBar();
    doc.querySelector('#confirm').checked = false;
    posts.length = 0;
    await save();
    ok(posts.length === 0 && /confirmation ticked/.test(textOf(doc.querySelector('#saveout')))
       && doc.querySelector('#saveout-wrap').hidden === false,
       'save: an identity key without the tick says so in view');
    EDITS.clear();
    await doc.querySelector('#saveout-dismiss').onclick();
    EDITS.set('VLAN_MANU_TAG_VID', '5000');
    refreshSaveBar();
    await save();
    ok(posts.length === 0 && textOf(doc.querySelector('#saveout')).includes(META.find((m) => m.name === 'VLAN_MANU_TAG_VID').label + ': ')
       && doc.querySelector('#saveout-wrap').hidden === false,
       'save: an invalid value says so in view');
    EDITS.clear();
    await doc.querySelector('#saveout-dismiss').onclick();
    globalThis.confirm = keepConfirm;
  }
  globalThis.fetch = realFetch;
  globalThis.confirm = () => false;

  /* A key the firmware ignores is shown, not offered, and says why; choosing
     the mode that reads it unlocks it before anything is saved. */
  {
    const { invalidEdits } = await import(join(root, 'web', 'validate.js'));
    const field = (name) => {
      let f = null;
      walk(doc.querySelector('#set-vlan'), (x) => {
        if ((x.tagName === 'input' || x.tagName === 'select') && x.dataset && x.dataset.name === name) f = x;
      });
      return f;
    };
    const vidRow = () => rowsOf('#set-vlan').find((r) => r.dataset.name === 'VLAN_MANU_TAG_VID');
    {
      /* A PLOAM password shorter than 10 octets is zero-padded, the way the wizard stores it. */
      const ploamAside = () => {
        let t = null;
        walk(doc.querySelector('#set-line'), (x) => {
          if (x.dataset && x.dataset.name === 'GPON_PLOAM_PASSWD') {
            walk(x, (y) => { if (y.className === 's-aside') t = textOf(y); });
          }
        });
        return t;
      };
      const was = S.VALUES.GPON_PLOAM_PASSWD;
      S.VALUES.GPON_PLOAM_PASSWD = '44454641554c54000000';
      renderAll();
      ok(ploamAside() === 'Reads as “DEFAULT”, padded with zero bytes', 'PLOAM aside: zero padding is read past');
      S.VALUES.GPON_PLOAM_PASSWD = '31323334353637383930';
      renderAll();
      ok(ploamAside() === 'Reads as “1234567890”', 'PLOAM aside: a full 10 characters read as they are');
      S.VALUES.GPON_PLOAM_PASSWD = '00000000000000000000';
      renderAll();
      ok(ploamAside() === 'Not printable ASCII', 'PLOAM aside: all zero bytes are not text');
      S.VALUES.GPON_PLOAM_PASSWD = '01000000000000000000';
      renderAll();
      ok(ploamAside() === 'Not printable ASCII', 'PLOAM aside: a control byte before the padding is not text');
      S.VALUES.GPON_PLOAM_PASSWD = was;
    }
    renderAll();
    {
      /* ODI_DEVICE_NAME: the header and the tab title say the name as text,
         and the fixed words again when it is empty, unset or only spaces. */
      const head = doc.querySelector('header.top .device');
      const wasTitle = doc.title;
      const wasName = S.VALUES.ODI_DEVICE_NAME;
      /* First load: the page as served has no fixed words to flash. */
      ok(/<title>ODI<\/title>/.test(readFileSync(join(root, 'web', 'index.html'), 'utf8')),
         'device name: the served header is empty and the title neutral until the name arrives');
      ok(!/class="device">[^<]/.test(readFileSync(join(root, 'web', 'index.html'), 'utf8')),
         'device name: index.html carries no fixed device text in the header');
      doc.title = 'ODI DFP-34X-2C2';
      delete S.VALUES.ODI_DEVICE_NAME;
      renderAll();
      ok(head.textContent === 'ODI DFP-34X-2C2' && doc.title === 'ODI DFP-34X-2C2', 'device name: unset shows the fixed header and title');
      /* The first request failed: no values, the fixed words are shown. */
      {
        const keep = S.VALUES; S.VALUES = undefined; head.textContent = '';
        renderDeviceNameFallback();
        ok(head.textContent === 'ODI DFP-34X-2C2' && doc.title === 'ODI DFP-34X-2C2', 'device name: a failed first request falls back to the fixed words');
        S.VALUES = keep;
      }
      S.VALUES.ODI_DEVICE_NAME = 'Garage 2IY3';
      renderAll();
      ok(head.textContent === 'Garage 2IY3' && doc.title === 'Garage 2IY3', 'device name: a name replaces the header and the title');
      const inSystem = (doc.querySelector('#set-system').children || []).some((c) => c.dataset && c.dataset.name === 'ODI_DEVICE_NAME');
      const inServices = (doc.querySelector('#set-services').children || []).some((c) => c.dataset && c.dataset.name === 'ODI_DEVICE_NAME');
      ok(inSystem && !inServices && !doc.querySelector('#name-block').hidden, 'device name: its field is on System > Access, not Config > Services');
      S.VALUES.ODI_DEVICE_NAME = '<b>x</b>';
      renderAll();
      ok(head.textContent === '<b>x</b>' && head.children.every((c) => c.nodeType === 3), 'device name: markup stays text');
      S.VALUES.ODI_DEVICE_NAME = '   ';
      renderAll();
      ok(head.textContent === 'ODI DFP-34X-2C2' && doc.title === 'ODI DFP-34X-2C2', 'device name: only spaces shows the fixed header');
      /* A rename, then an outage and the recovery: the title carries the
         name in force, never one cached at an earlier outage. */
      {
        const { markFresh, markFailed } = await import(join(root, 'web', 'status.js'));
        const T0 = 9e9;
        markFresh(T0);
        S.VALUES.ODI_DEVICE_NAME = 'Garage 2IY3';
        renderAll();
        markFailed(T0 + 1000);
        ok(doc.title === 'No answer \u00b7 Garage 2IY3', 'device name: an outage after a rename shows the new name behind No answer');
        S.VALUES.ODI_DEVICE_NAME = 'Other';
        renderAll();
        ok(doc.title === 'No answer \u00b7 Other' && head.textContent === 'Other',
           'device name: a rename during an outage keeps the No answer prefix in front of the new name');
        markFresh(T0 + 2000);
        ok(doc.title === 'Other', 'device name: the recovery restores the name in force');
        S.VALUES.ODI_DEVICE_NAME = 'Third';
        renderAll();
        ok(doc.title === 'Third', 'device name: and a later rename still reaches the title');
      }
      /* A restore reads the stored values back, so the header and the title
         show a restored name without a reload. */
      {
        const { applyAndRefresh } = await import(join(root, 'web', 'restore.js'));
        const keepFetch = globalThis.fetch;
        const posted = [];
        globalThis.fetch = async (path, opts) => {
          if (opts && opts.method === 'POST' && path === '/api/config') {
            const body = new URLSearchParams(opts.body);
            posted.push(body.get('ODI_DEVICE_NAME'));
            return { ok: true, status: 200, json: async () => ({ results: [{ name: 'ODI_DEVICE_NAME', ok: true, value: body.get('ODI_DEVICE_NAME') }] }) };
          }
          if (String(path).startsWith('/api/values'))
            return { ok: true, status: 200, json: async () => ({ ...S.VALUES, ODI_DEVICE_NAME: 'Restored' }) };
          return keepFetch(path, opts);
        };
        const r = await applyAndRefresh([['ODI_DEVICE_NAME', 'Restored']], false);
        ok(posted[0] === 'Restored' && r.fresh && r.results.length === 1 && r.results[0].ok,
           'restore: the pairs are written and the values read back');
        ok(head.textContent === 'Restored' && doc.title === 'Restored', 'restore: the header and the title show the restored name');
        globalThis.fetch = async (path, opts) => {
          if (opts && opts.method === 'POST') return { ok: true, status: 200, json: async () => ({ results: [{ name: 'ODI_DEVICE_NAME', ok: true }] }) };
          if (String(path).startsWith('/api/values')) throw new Error('network');
          return keepFetch(path, opts);
        };
        const r2 = await applyAndRefresh([['ODI_DEVICE_NAME', 'Lost']], false);
        ok(!r2.fresh && r2.results.length === 1 && head.textContent === 'Restored',
           'restore: a failed read-back leaves the page as it was and reports it');
        globalThis.fetch = keepFetch;
      }
      if (wasName === undefined) delete S.VALUES.ODI_DEVICE_NAME; else S.VALUES.ODI_DEVICE_NAME = wasName;
      doc.title = wasTitle;
      renderAll();
    }
    {
      /* The serial number field takes a modem ID and shows the stored form. */
      let sn = null;
      let aside = null;
      walk(doc.querySelector('#set-line'), (x) => {
        if (x.tagName === 'input' && x.dataset && x.dataset.name === 'GPON_SN') sn = x;
      });
      const find = () => {
        walk(doc.querySelector('#set-line'), (x) => {
          if (x.children && x.children.includes(sn)) aside = x.children.find((c) => c.className === 's-aside');
        });
        return textOf(aside);
      };
      const was = sn.value;
      sn.value = 'ODIX00000001';
      sn.oninput();
      ok(find() === 'In hex: 4F44495800000001', 'serial field: the serial is shown in hex under the field');
      sn.value = '4f44 4958 0000 00a9';
      sn.oninput();
      ok(sn.value === 'ODIX000000a9' && EDITS.get('GPON_SN') === 'ODIX000000a9' && find() === 'In hex: 4F444958000000A9'
         && !sn.classList.contains('invalid'),
         'serial field: 16 hex digits are converted in the field, and the converted form is the pending edit');
      sn.value = 'ODIX0000';
      sn.oninput();
      ok(/modem ID/.test(find()), 'serial field: an unfinished serial shows the hint instead');
      sn.value = was;
      sn.oninput();
      ok(!EDITS.has('GPON_SN'), 'serial field: back to the stored value, nothing is pending');
    }
    /* An image that does not say what it reads keeps the rows of the two keys. */
    const keptSettings = S.SETTINGS;
    S.SETTINGS = {};
    renderAll();
    ok(field('VLAN_MANU_TAG_VID') !== null, 'gated: the VLAN ID is editable in manual mode');
    EDITS.set('VLAN_MANU_TAG_VID', '100');
    const mode = field('VLAN_CFG_TYPE');
    mode.value = '0';
    mode.oninput();
    ok(field('VLAN_MANU_TAG_VID') === null && /Not editable now/.test(textOf(vidRow()))
       && /VLAN_CFG_TYPE=1/.test(textOf(vidRow())),
       'gated: config mode 0 locks the VLAN ID and names the key that unlocks it');
    ok(/Not used in this mode/.test(textOf(vidRow())) && /Stored/.test(textOf(vidRow())),
       'gated: and shows no value in the field, only under Details');
    ok(!EDITS.has('VLAN_MANU_TAG_VID'), 'gated: and drops the VLAN ID edit made before');
    field('VLAN_CFG_TYPE').value = '1';
    field('VLAN_CFG_TYPE').oninput();
    ok(field('VLAN_MANU_TAG_VID') !== null && !EDITS.has('VLAN_CFG_TYPE'),
       'gated: setting mode 1 back unlocks it, with nothing pending');
    S.SETTINGS = keptSettings;
    renderAll();
    const radio = (id) => {
      let r = null;
      walk(doc.querySelector('#set-vlan'), (x) => { if (x.tagName === 'input' && x.type === 'radio' && x.value === id) r = x; });
      return r;
    };
    const pick = (id) => radio(id).onchange();
    ok(field('VLAN_CFG_TYPE') === null && radio('stick').checked && field('VLAN_MANU_TAG_VID') !== null,
       'VLAN choice: takes the place of the two rows on an image that says what it reads, with the VLAN ID inside');
    EDITS.set('VLAN_MANU_TAG_VID', '100');
    pick('olt');
    ok(EDITS.get('VLAN_CFG_TYPE') === '0' && !EDITS.has('VLAN_MANU_TAG_VID') && !vidRow(),
       'VLAN choice: the rules of the OLT leave no VLAN ID, and drop the one typed');
    {
      /* The firmware applies the key with the OLT rules (mode 0) as well as
         with the manual tag, so mode 0 leaves the switch editable and keeps
         a pending edit of it. */
      const eapRow = rowsOf('#set-vlan').find((r) => r.dataset.name === 'VLAN_EAPOL_UNTAGGED');
      ok(field('VLAN_EAPOL_UNTAGGED') !== null && field('VLAN_EAPOL_UNTAGGED').tagName === 'select'
         && eapRow && !/Not editable now/.test(textOf(eapRow)),
         'gated: config mode 0 leaves the EAPOL switch editable (OLT rules)');
      ok(S.META.VLAN_EAPOL_UNTAGGED && !S.META.VLAN_EAPOL_UNTAGGED.depends
         && /OLT rules/.test(S.META.VLAN_EAPOL_UNTAGGED.help || '')
         && /does nothing/.test(S.META.VLAN_EAPOL_UNTAGGED.help || '')
         && !/Used only when VLAN config mode is 1/.test(S.META.VLAN_EAPOL_UNTAGGED.help || ''),
         'gated: the EAPOL help says it works with the OLT rules and when it does nothing');
    }
    {
      /* OMCI_MCAST_VID and SVLAN_TPID_8100 are VLAN-page rows, never gated on
         the manual tag: omcid reads them with either VLAN config mode. */
      const mv = rowsOf('#set-vlan').find((r) => r.dataset.name === 'OMCI_MCAST_VID');
      const sv = rowsOf('#set-vlan').find((r) => r.dataset.name === 'SVLAN_TPID_8100');
      ok(mv && !/Not editable now/.test(textOf(mv)) && field('OMCI_MCAST_VID') !== null
         && field('OMCI_MCAST_VID').tagName === 'input',
         'OMCI_MCAST_VID: a text field on the VLAN subtab, editable in config mode 0');
      ok(sv && !/Not editable now/.test(textOf(sv)) && field('SVLAN_TPID_8100') !== null
         && field('SVLAN_TPID_8100').tagName === 'select',
         'SVLAN_TPID_8100: an on/off choice on the VLAN subtab, editable in config mode 0');
      const hv = S.META.OMCI_MCAST_VID.help || '';
      const hs = S.META.SVLAN_TPID_8100.help || '';
      ok(!S.META.OMCI_MCAST_VID.depends && /never attaches/.test(hv) && /Leave it empty/.test(hv)
         && /at once, no reboot/.test(hv),
         'OMCI_MCAST_VID help: what it is for, when to leave it empty, and that it applies at once');
      ok(!S.META.SVLAN_TPID_8100.depends && /Do not set it/.test(hs) && /IGMP snooping does not run/.test(hs)
         && /Experimental/.test(hs) && /needs a reboot/.test(hs) && !/ISP1|ISP2/.test(hv + hs),
         'SVLAN_TPID_8100 help: the limits, that it stops IGMP snooping, experimental and a reboot');
      const svRow = { name: 'SVLAN_TPID_8100', type: 'int' };
      ok(S.META.SVLAN_TPID_8100.options.split('|').length === 2
         && valueProblem(svRow, '2') !== null && valueProblem(svRow, '1') === null,
         'SVLAN_TPID_8100: only 0 and 1');
    }
    pick('stick');
    ok(field('VLAN_MANU_TAG_VID') !== null && EDITS.size === 0, 'VLAN choice: back to the stored one, with nothing pending');
    ok(field('VLAN_EAPOL_UNTAGGED') !== null && field('VLAN_EAPOL_UNTAGGED').tagName === 'select',
       'gated: and the EAPOL switch is a choice again');
    {
      /* The VLAN ID offers the VIDs of the tag filters of the OLT (ME 84) and
         still takes any other; it fills one in only right after the user
         turned the manual tag on, and only on an empty key. */
      const { forgetFilterVids } = await import(join(root, 'web', 'config.js'));
      const listOf = () => {
        let l = null;
        walk(vidRow(), (x) => { if (x.tagName === 'datalist') l = x; });
        return l;
      };
      const settle = () => new Promise((r) => setTimeout(r, 0));
      const was = S.VALUES.VLAN_MANU_TAG_VID;
      const wasType = S.VALUES.VLAN_CFG_TYPE;
      const was84 = OMCI['84'];
      const turnManualOn = async () => {
        S.VALUES.VLAN_CFG_TYPE = '0';
        renderAll();
        pick('stick');
        await settle();
      };
      forgetFilterVids();
      renderAll();
      await settle();
      ok(field('VLAN_MANU_TAG_VID').getAttribute('list') === listOf().id
         && listOf().children.map((o) => o.value).join(',') === '75,1600'
         && /allows VLANs 75, 1600/.test(textOf(vidRow())),
         'VLAN ID: the field offers the VIDs of the tag filters, each once');
      ok(field('VLAN_MANU_TAG_VID').value === was && !EDITS.has('VLAN_MANU_TAG_VID'),
         'VLAN ID: two VIDs fill in nothing');
      OMCI['84'] = was84.replace('VID 1600', 'VID 75');
      S.VALUES.VLAN_MANU_TAG_VID = '';
      forgetFilterVids();
      renderAll();
      await settle();
      ok(field('VLAN_MANU_TAG_VID').value === '' && !EDITS.has('VLAN_MANU_TAG_VID') && EDITS.size === 0,
         'VLAN ID: loading the page fills in nothing, even with one VID on an empty key');
      await turnManualOn();
      ok(field('VLAN_MANU_TAG_VID').value === '75' && EDITS.get('VLAN_MANU_TAG_VID') === '75'
         && field('VLAN_MANU_TAG_VID').classList.contains('changed'),
         'VLAN ID: turning the manual tag on fills in the one VID, as an edit Save still has to take');
      renderAll();
      await settle();
      EDITS.delete('VLAN_MANU_TAG_VID');
      renderAll();
      await settle();
      ok(field('VLAN_MANU_TAG_VID').value === '' && !EDITS.has('VLAN_MANU_TAG_VID'),
         'VLAN ID: dropping that edit leaves the field empty, a later draw fills in nothing');
      EDITS.clear();
      S.VALUES.VLAN_MANU_TAG_VID = '35';
      await turnManualOn();
      ok(field('VLAN_MANU_TAG_VID').value === '35' && !EDITS.has('VLAN_MANU_TAG_VID')
         && listOf().children.length === 1,
         'VLAN ID: a stored value is never changed, the VID is only offered');
      EDITS.clear();
      S.VALUES.VLAN_CFG_TYPE = wasType;
      OMCI['84'] = '';
      S.VALUES.VLAN_MANU_TAG_VID = '';
      forgetFilterVids();
      renderAll();
      await settle();
      ok(field('VLAN_MANU_TAG_VID').value === '' && !EDITS.has('VLAN_MANU_TAG_VID')
         && listOf().children.length === 0 && !/The OLT allows/.test(textOf(vidRow())),
         'VLAN ID: no filters, a plain field');
      OMCI['84'] = was84;
      S.VALUES.VLAN_MANU_TAG_VID = was;
      forgetFilterVids();
      renderAll();
    }
    EDITS.set('VLAN_CFG_TYPE', '0');
    EDITS.set('VLAN_MANU_TAG_VID', '100');
    ok(invalidEdits().some(([k, why]) => k === 'VLAN_MANU_TAG_VID' && /ignored by the firmware/.test(why)),
       'gated: Save refuses a leftover edit to an ignored key');
    EDITS.clear();
    renderAll();
  }

  /* The FwdOp override leaves the attribute as the OLT wrote it, so the OMCI
     tab still shows the old code: the row says so once a value is stored. */
  {
    const fwdRow = () => rowsOf('#set-vlan').find((r) => r.dataset.name === 'RTK_DEVINFO_SPECVER');
    const before = S.VALUES.RTK_DEVINFO_SPECVER;
    S.VALUES.RTK_DEVINFO_SPECVER = '';
    renderAll();
    ok(fwdRow() && !/keep showing the FwdOp/.test(textOf(fwdRow())), 'FwdOp override: no note while the key is empty');
    S.VALUES.RTK_DEVINFO_SPECVER = '0x1102:0x00,0x110b:0x00';
    renderAll();
    ok(fwdRow() && /keep showing the FwdOp the OLT set/.test(textOf(fwdRow())) && /omcli vlan over ssh/.test(textOf(fwdRow()))
       && /pon\/omcli_vlan\.txt in the diagnostics bundle/.test(textOf(fwdRow())) && !/stays 0x10/.test(textOf(fwdRow())),
       'FwdOp override: with a value stored the row says the MIB still shows the OLT code, and both ways to check');
    if (before === undefined) delete S.VALUES.RTK_DEVINFO_SPECVER; else S.VALUES.RTK_DEVINFO_SPECVER = before;
    renderAll();
  }

  /* OMCI_VEIP_SLOT_ID does nothing without bit 256 of OMCI_CUSTOM_ME, which
     the page cannot edit: the row says so, and says what to run. */
  {
    const slotRow = () => rowsOf('#set-expert').find((r) => r.dataset.name === 'OMCI_VEIP_SLOT_ID');
    S.VALUES.OMCI_CUSTOM_ME = '65536';
    renderAll();
    ok(slotRow() && /Has no effect yet/.test(textOf(slotRow())) && /flash set OMCI_CUSTOM_ME 65792/.test(textOf(slotRow())),
       'VEIP slot: without bit 256 the row says it does nothing and gives the value to set');
    S.VALUES.OMCI_CUSTOM_ME = '65792';
    renderAll();
    ok(slotRow() && !/Has no effect yet/.test(textOf(slotRow())), 'VEIP slot: with bit 256 set there is no warning');
    S.VALUES.OMCI_CUSTOM_ME = '1';
    renderAll();
  }

  /* An identity key the switch keeps from the OLT changes nothing on the
     line: no cost in the save bar, and no Apply now after the save. */
  EDITS.set('OMCI_SW_VER1', 'V9');
  refreshSaveBar();
  ok(textOf(doc.querySelector('#saveclasses')) === '',
     'save bar: an unreported identity key carries no cost');
  EDITS.clear();
  refreshSaveBar();
  const out1 = new El('div');
  await followUp({ needs: ['omci'], interrupts: true }, ['OMCI_SW_VER1'], out1);
  ok(/Not reported to the OLT/.test(textOf(out1)) && !/Apply now/.test(textOf(out1)),
     'followUp: an unreported identity key is not offered Apply now');
  const out2 = new El('div');
  await followUp({ needs: ['omci'], interrupts: true }, ['GPON_SN'], out2);
  ok(/Apply now/.test(textOf(out2)), 'followUp: the serial number is offered Apply now');
  const out3 = new El('div');
  await followUp({ needs: ['omci'], interrupts: true }, ['OMCI_SW_VER1', 'GPON_SN'], out3);
  ok(/Apply now/.test(textOf(out3)), 'followUp: and so is a batch with one reported key in it');

  /* VLAN keys alone are applied at once, as live, so omcid applies nothing
     that re-registers. A deferred answer (an identity change saved earlier
     is waiting too) is said, with the Apply now that does both. */
  {
    const keepFetch = globalThis.fetch;
    const sent = [];
    let answer = { ok: true, applied: true, output: 'rebuilt' };
    let status = 200;
    globalThis.fetch = async (path, opts) => {
      if (String(path) === '/api/apply') {
        sent.push(String(opts.body));
        return { ok: status === 200, status, json: async () => answer };
      }
      return keepFetch(path, opts);
    };
    const out4 = new El('div');
    await followUp({ needs: ['omci'], interrupts: false }, ['VLAN_MANU_TAG_VID'], out4);
    ok(sent.length === 1 && sent[0] === 'what=omci-live' && /Applied without a re-registration/.test(textOf(out4)),
       'followUp: VLAN keys alone are applied at once, as live: ' + sent.join(' | '));
    /* apply.sh exits 0 also when omcid found no difference: nothing ran then. */
    answer = { ok: true, applied: true, output: 'apply: omcid 412 told to reload its configuration\napply: nothing changed in the store; nothing done' };
    for (const full of [false, true]) {
      const o = new El('div');
      await applyOmci(o, full, !full);
      ok(/Nothing was waiting/.test(textOf(o)) && !/Applied|once the OLT is done/.test(textOf(o)),
         `apply: ${full ? 'the full' : 'the live'} one that found nothing to do does not say Applied`);
      sent.pop();
    }
    answer = { ok: true, applied: true, reregistered: true, output: 'the last reload left the ONU off the line: this one re-registers it' };
    const out4b = new El('div');
    await followUp({ needs: ['omci'], interrupts: false }, ['VLAN_MANU_TAG_VID'], out4b);
    ok(/Applied, and the ONU re-registers/.test(textOf(out4b)) && !/without a re-registration/.test(textOf(out4b))
       && !/in place/.test(textOf(out4b)),
       'followUp: a live apply that re-registered says so, not "without", nor "in place" while it waited');
    sent.pop(); /* the counts below are of the other answers */
    answer = { ok: false, applied: false, deferred: true, output: 'identity changed (GPON_SN) and NOT applied' };
    const out5 = new El('div');
    await followUp({ needs: ['omci'], interrupts: false }, ['VLAN_MANU_TAG_VID'], out5);
    ok(/an identity change saved earlier/.test(textOf(out5)) && /Apply now/.test(textOf(out5))
       && !/re-registration|Apply failed/.test(textOf(out5)),
       'followUp: a deferred live apply says why and offers Apply now');
    /* Its Apply now is the full apply, after the confirm. */
    const keepConfirm = globalThis.confirm;
    globalThis.confirm = () => true;
    answer = { ok: true, applied: true, output: 'reregistered' };
    await out5.children.find((n) => n.tagName === 'button').onclick();
    ok(sent.length === 3 && sent[2] === 'what=omci' && /Applied\. The Status tab shows O5/.test(textOf(out5))
       && !out5.children.some((n) => n.tagName === 'button'),
       'followUp: Apply now after a deferred apply is the full apply, and goes once it ran: ' + sent.join(' | '));
    globalThis.confirm = keepConfirm;
    /* An apply.sh without omci-live, or no apply.sh: nothing applied either. */
    answer = { ok: false, applied: false, unsupported: true, output: 'usage: apply.sh network|omci' };
    const out7 = new El('div');
    await followUp({ needs: ['omci'], interrupts: false }, ['VLAN_MANU_TAG_VID'], out7);
    ok(sent[3] === 'what=omci-live' && /cannot apply VLAN keys on their own/.test(textOf(out7))
       && /Apply now applies all pending OMCI changes/.test(textOf(out7)) && !/re-registration\.|Apply failed/.test(textOf(out7)),
       'followUp: an image that cannot apply live says so and offers Apply now');
    /* A confd older than the page does not know omci-live and refuses it;
       it is not run as the full apply, and the page offers that one. */
    answer = { ok: false, error: 'what must be network, omci, syslog, ntp, igmp or sfp' };
    status = 400;
    ok(/Nothing was applied: this image/.test(textOf(out7)) && !/Saved, not applied/.test(textOf(out7)),
       'followUp: and it does not say that something waits, which it cannot know');
    const out8 = new El('div');
    await followUp({ needs: ['omci'], interrupts: false }, ['VLAN_MANU_TAG_VID'], out8);
    ok(sent[4] === 'what=omci-live' && /cannot apply VLAN keys on their own/.test(textOf(out8))
       && /Apply now/.test(textOf(out8)) && !/Apply failed/.test(textOf(out8)),
       'followUp: a confd that refuses omci-live is an image that cannot apply live, with Apply now');
    status = 200;
    const out6 = new El('div');
    await followUp({ needs: ['omci'], interrupts: true }, ['GPON_SN'], out6);
    ok(sent.length === 5, 'followUp: an identity key is not applied on its own, live or not');
    /* HOST_PAUSE and GPON_MCAST_DROP are live: each runs its own action
       straight after the save, and a failure is said, not hidden. */
    answer = { ok: true, applied: true, output: 'applied' };
    const outP = new El('div');
    await followUp({ needs: ['pause', 'mcast'], interrupts: false }, ['HOST_PAUSE', 'GPON_MCAST_DROP'], outP);
    ok(sent[5] === 'what=pause' && sent[6] === 'what=mcast' && sent.length === 7
       && /PAUSE toward the router is applied now/.test(textOf(outP)) && /multicast filter/.test(textOf(outP)),
       'followUp: HOST_PAUSE and GPON_MCAST_DROP each run their live action after the save');
    answer = { ok: false, applied: false, output: 'apply.sh mcast: boot replay not finished' };
    const outF = new El('div');
    await followUp({ needs: ['mcast'], interrupts: false }, ['GPON_MCAST_DROP'], outF);
    ok(sent.length === 8 && /not applied/.test(textOf(outF)), 'followUp: a failed mcast apply is reported as not applied');
    /* The value is stored, so the save cannot be repeated: every failed apply
       comes with its own way to run it again. */
    for (const [needs, keys, label, daemon] of [
      [['mcast'], ['GPON_MCAST_DROP'], /^Try again/], [['sfp'], ['SFP_HOST_DDM'], /^Try again/],
      [['ntp'], ['NTP_SERVER'], /^Try again/, 'ntpd'], [['network'], ['LAN_ENABLE_IP2'], /^Try again/],
      [['omci'], ['VLAN_MANU_TAG_VID'], /^Try again/]]) {
      const o = new El('div');
      const from = sent.length;
      const btn = () => o.children.find((n) => n.tagName === 'button' && label.test(textOf(n)));
      answer = { ok: false, applied: false, output: '' };
      await followUp({ needs, interrupts: false }, keys, o);
      const first = btn();
      answer = { ok: true, applied: true, output: '' };
      if (first) await first.onclick();
      ok(first && !btn() && sent.length === from + 2 && sent[from] === sent[from + 1]
         && (!daemon || new RegExp(daemon + ' restarted with').test(textOf(o))),
         `followUp: a failed ${needs[0]} apply is offered again, and the offer goes once it worked`);
      sent.length = from;
    }
    /* omcid not done when apply.sh stops waiting: exit 0, and only the output says so. */
    {
      const still = (what, extra = {}) => ({ ok: true, applied: true, ...extra,
        output: `apply: omcid 412 told to reload its configuration\napply: ${what}: still working after 20 s (x); omcid carries on and logs event=reload_done when it ends` });
      const o = new El('div');
      let ran = 0;
      doc.addEventListener('omci-ran', () => { ran++; });
      answer = still('vlan');
      await followUp({ needs: ['omci'], interrupts: false }, ['VLAN_MANU_TAG_VID'], o);
      ok(/Not finished yet/.test(textOf(o)) && !/Applied/.test(textOf(o)), 'apply: a live one still running at the limit is not shown as applied');
      ok(ran === 1, 'apply: and Status is told that the VLAN rules may change');
      answer = { ok: true, applied: true, output: 'apply: nothing changed in the store; nothing done' };
      const b = o.children.find((n) => n.tagName === 'button' && /^Try again/.test(textOf(n)));
      if (b) await b.onclick();
      ok(b && /Nothing was waiting/.test(textOf(o)) && !o.children.some((n) => n.tagName === 'button'), 'apply: and its Try again finds out that it is done');
      if (b) sent.pop();
      for (const [full, extra] of [[true, {}], [false, { reregistered: true }]]) {
        const o2 = new El('div');
        answer = still('identity', extra);
        await applyOmci(o2, full, !full);
        ok(/Started, and the ONU still registers/.test(textOf(o2)) && !/Applied/.test(textOf(o2)),
           `apply: ${full ? 'a full one' : 'a live one that re-registers'} still running says so`);
        sent.pop();
      }
      sent.pop();
    }
    /* confd cuts apply.sh off at its time limit and answers with no output. */
    for (const [needs, key] of [['mcast', 'GPON_MCAST_DROP'], ['network', 'LAN_ENABLE_IP2'], ['omci', 'VLAN_MANU_TAG_VID']]) {
      for (const [output, re] of [['', /apply\.sh gave no answer, and it may still take effect/], ['apply: no omcid is running', /see above/]]) {
        const o = new El('div');
        answer = { ok: false, applied: false, output };
        await followUp({ needs: [needs], interrupts: false }, [key], o);
        ok(re.test(textOf(o)) && (output || !/see above/.test(textOf(o))), `followUp: a failed ${needs} apply ${output ? 'with' : 'without'} output: ${textOf(o)}`);
        sent.pop();
      }
    }
    /* The button that ran goes, and the focus with it: it moves to the answer,
       unless it was not on the button or something else has it by then. */
    {
      const keepFocus = El.prototype.focus;
      El.prototype.focus = function focus() { doc.activeElement = this; };
      for (const [what, press, taken] of [['by keyboard', true, false], ['without the focus', false, false], ['with a dialog open after it', true, true]]) {
        const o = new El('div');
        const other = new El('h2');
        answer = { ok: false, applied: false, output: '' };
        await followUp({ needs: ['mcast'], interrupts: false }, ['GPON_MCAST_DROP'], o);
        const b = o.children.find((n) => n.tagName === 'button');
        doc.activeElement = press ? b : doc.body;
        const gone = b.remove;
        b.remove = () => { gone.call(b); if (press) doc.activeElement = taken ? other : doc.body; };
        await b.onclick();
        const at = doc.activeElement;
        ok(taken ? at === other : press ? /not applied/.test(textOf(at)) && at.tabIndex === -1 && o.children[o.children.indexOf(at) + 1].tagName === 'button' : at === doc.body,
           `apply: a button pressed ${what}: the focus ${taken ? 'stays there' : press ? 'goes to the answer, before Try again' : 'is left alone'}`);
        sent.length -= 2;
      }
      El.prototype.focus = keepFocus;
      delete doc.activeElement;
    }
    /* No answer at all: the address may have moved, or the request got lost. */
    {
      const stub = globalThis.fetch;
      const o = new El('div');
      const btn = () => o.children.find((n) => n.tagName === 'button' && /^Try again/.test(textOf(n)));
      globalThis.fetch = async () => { throw new TypeError('Failed to fetch'); };
      await followUp({ needs: ['network'], interrupts: false }, ['LAN_ENABLE_IP2'], o);
      const first = btn();
      globalThis.fetch = stub;
      answer = { ok: true, applied: true, output: '' };
      if (first) await first.onclick();
      ok(first && /if the address changed/.test(textOf(o)) && /Addresses applied/.test(textOf(o)) && !btn(),
         'followUp: a network apply without an answer is offered again too');
      if (first) sent.pop();
    }
    {
      const stub = globalThis.fetch;
      const keepC = globalThis.confirm;
      const o = new El('div');
      const btns = () => o.children.filter((n) => n.tagName === 'button' && /^Reboot/.test(textOf(n)));
      globalThis.confirm = () => true;
      globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({ ok: false, error: 'a write is running' }) });
      await followUp({ needs: ['reboot'], interrupts: false }, ['ELAN_MAC_ADDR'], o);
      await btns()[0].onclick();
      ok(/a write is running/.test(textOf(o)) && btns().length === 1, 'followUp: a refused reboot is offered again');
      globalThis.fetch = stub;
      globalThis.confirm = keepC;
    }
    {
      const { doApply } = await import(join(root, 'web', 'save.js'));
      const b = new El('button');
      b.textContent = 'Apply now: restarts OMCI';
      const host = new El('div');
      host.append(b);
      const from = sent.length;
      answer = { ok: false, applied: false, error: 'omci_app did not come back' };
      await doApply({ target: b }, 'omci');
      ok(host.children.length === 1 && b.disabled === false && b.textContent === 'Apply now: restarts OMCI',
         'stock-based image: a failed apply keeps its button');
      answer = { ok: true, applied: true };
      await doApply({ target: b }, 'omci');
      ok(host.children.length === 0, 'stock-based image: one that worked takes it off');
      doc.querySelector('#saveout').textContent = '';
      sent.length = from;
    }
    /* DNS_SERVERS: the dns action runs before the services that resolve with it. */
    answer = { ok: true, applied: true, output: 'applied' };
    const outD = new El('div');
    await followUp({ needs: ['ntp', 'dns'], interrupts: false }, ['DNS_SERVERS', 'NTP_SERVER'], outD);
    ok(sent[8] === 'what=dns' && sent[9] === 'what=ntp' && sent.length === 10 && /DNS servers applied/.test(textOf(outD)),
       'followUp: DNS_SERVERS runs the dns action first, then ntpd restarts');
    /* MGMT_VLAN and MGMT_VLAN_ADDR share one live action, run once, and its plan line is shown. */
    answer = { ok: true, applied: true, output: 'network: would set mgmt to VLAN 100 192.168.40.2/30 (was none no address)' };
    const outV = new El('div');
    const fromV = sent.length;
    await followUp({ needs: ['mgmt-vlan'], interrupts: false }, ['MGMT_VLAN', 'MGMT_VLAN_ADDR'], outV);
    ok(sent.slice(fromV).join(',') === 'what=mgmt-vlan' && /would set mgmt to VLAN 100/.test(textOf(outV))
       && /Applied\. The management VLAN/.test(textOf(outV)),
       'followUp: the management VLAN keys run apply.sh mgmt-vlan once and show its plan line');
    sent.length = fromV;
    /* POSIX_TZ_STRING: a live action of its own, run once, success and failure said. */
    answer = { ok: true, applied: true, output: 'tz: event=written time zone ICT-7' };
    const outT = new El('div');
    const fromT = sent.length;
    await followUp({ needs: ['tz'], interrupts: false }, ['POSIX_TZ_STRING'], outT);
    ok(sent.slice(fromT).join(',') === 'what=tz' && /Applied\. The time zone is set now/.test(textOf(outT)),
       'followUp: POSIX_TZ_STRING runs apply.sh tz once and says it is applied');
    answer = { ok: false, applied: false, output: 'tz: event=invalid POSIX_TZ_STRING is not used' };
    const outTF = new El('div');
    await followUp({ needs: ['tz'], interrupts: false }, ['POSIX_TZ_STRING'], outTF);
    ok(sent.length === fromT + 2 && /not applied/.test(textOf(outTF)), 'followUp: a failed tz apply is reported as not applied');
    sent.length = fromT;
    answer = { ok: false, applied: false, output: '', error: 'timed out' };
    const outDF = new El('div');
    await followUp({ needs: ['dns'], interrupts: false }, ['DNS_SERVERS'], outDF);
    ok(sent.length === 11 && /not applied/.test(textOf(outDF)), 'followUp: a failed dns apply is reported as not applied');
    ok(/Try again: DNS servers Service restart/.test(textOf(outDF)), 'followUp: and its Try again says that it restarts services, as the DNS row does');
    /* The dns action restarts ntpd and syslogd itself, for a stored name, and
       says which: those are not restarted a second time. */
    const run = async (needs, ans) => {
      answer = ans;
      const o = new El('div');
      const from = sent.length;
      await followUp({ needs, interrupts: false }, [], o);
      return sent.slice(from).join(',');
    };
    ok(await run(['ntp', 'syslog', 'dns'], { ok: true, output: 'apply: ntpd restarted; init will reread the service settings\napply: dns restarted: ntpd' }) === 'what=dns,what=syslog',
       'followUp: ntpd restarted by the dns action is not restarted again, syslogd still is');
    ok(await run(['ntp', 'syslog', 'dns'], { ok: true, output: 'apply: dns restarted: ntpd syslogd' }) === 'what=dns',
       'followUp: both restarted by the dns action: neither action runs');
    ok(await run(['ntp', 'syslog', 'dns'], { ok: true, output: 'apply: dns restarted: nothing' }) === 'what=dns,what=syslog,what=ntp',
       'followUp: nothing restarted by the dns action (literals): ntp and syslog run as usual');
    ok(await run(['ntp', 'dns'], { ok: false, output: 'apply: dns restarted: ntpd', error: 'x' }) === 'what=dns,what=ntp',
       'followUp: a failed dns action does not count as a restart');
    ok(await run(['ntp', 'dns'], { ok: true, output: 'applied' }) === 'what=dns,what=ntp',
       'followUp: an output without the line (an older image) keeps the old behaviour');
    ok(await run(['ntp', 'igmp'], { ok: true, output: 'apply: dns restarted: ntpd syslogd' }) === 'what=ntp,what=igmp',
       'followUp: without the dns action the line means nothing');
    globalThis.fetch = keepFetch;
  }
}

/* Without the table, the page is what it was: every key offered. */
for (const k of Object.keys(S.SETTINGS)) delete S.SETTINGS[k];
renderAll();
ok(inputsOf('#sections') > 100,
   'with no settings table every key is editable, as before');

/* The theme toggle: default follows the browser, a click sets data-theme on
   <html>, persists it, and flips the label; storage that throws is survived. */
{
  const dom = await import(join(root, 'web', 'dom.js'));
  const store = new Map();
  globalThis.localStorage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v) };
  globalThis.matchMedia = () => ({ matches: false, addEventListener: () => {} });
  const btn = doc.querySelector('#themetoggle');
  let click;
  btn.addEventListener = (ev, fn) => { if (ev === 'click') click = fn; };
  ok(!doc.documentElement.dataset.theme && dom.currentTheme() === 'dark',
     'theme: no choice made follows the browser (dark here)');
  dom.wireTheme();
  ok(btn.getAttribute('aria-label') === 'Switch to light mode', 'theme: label names the mode it switches to');
  ok(doc.querySelector('#ico-sun').getAttribute('hidden') === null && doc.querySelector('#ico-moon').getAttribute('hidden') !== null,
     'theme: in dark mode the sun is shown');
  click();
  ok(doc.documentElement.dataset.theme === 'light' && store.get(dom.THEME_KEY) === 'light',
     'theme: a click sets data-theme and persists it');
  ok(btn.getAttribute('aria-label') === 'Switch to dark mode' && doc.querySelector('#ico-moon').getAttribute('hidden') === null && doc.querySelector('#ico-sun').getAttribute('hidden') !== null,
     'theme: the label and icon follow the choice');
  click();
  ok(doc.documentElement.dataset.theme === 'dark' && store.get(dom.THEME_KEY) === 'dark',
     'theme: a second click goes back');
  globalThis.localStorage = { getItem: () => { throw new Error('blocked'); }, setItem: () => { throw new Error('blocked'); } };
  let threw = false;
  try { click(); } catch (e) { threw = true; }
  ok(!threw && doc.documentElement.dataset.theme === 'light', 'theme: works with storage blocked');
  const html = readFileSync(join(root, 'web', 'index.html'), 'utf8');
  const head = html.slice(0, html.indexOf('</head>'));
  ok(/<script>[^<]*localStorage\.getItem\("odi-theme"\)[^<]*<\/script>/.test(head) &&
     head.indexOf('localStorage') < head.indexOf('style.css'),
     'theme: an inline script in the head sets the attribute before the stylesheet');
  ok(dom.THEME_KEY === 'odi-theme', 'theme: the head script and dom.js use one storage key');
  const css = readFileSync(join(root, 'web', 'style.css'), 'utf8');
  ok(/:root\[data-theme="light"\]\s*\{/.test(css) && /:root:not\(\[data-theme="dark"\]\)/.test(css),
     'theme: style.css lets data-theme override the media query');
  delete doc.documentElement.dataset.theme;
}

/* Receive and transmit are read at the same size, weight and unit styling. */
{
  const css = readFileSync(join(root, 'web', 'style.css'), 'utf8');
  const rules = [...css.matchAll(/([^{}]*\.m-read[^{}]*)\{([^}]*)\}/g)].map((m) => [m[1].trim(), m[2].trim()]);
  const forMeter = (sel) => rules.filter(([s]) => s.split(',').some((x) => x.includes(sel)));
  ok(forMeter('#rx').length === 0 && forMeter('#tx').length === 0,
     'readout: no rule sizes receive or transmit differently');
  ok(rules.filter(([s]) => /\.m-read \.num\b/.test(s)).length === 1 &&
     rules.filter(([s]) => /\.m-read \.unit\b/.test(s)).length === 1,
     'readout: one rule for the number and one for the unit, shared by both meters');
}

/* --- DNS_SERVERS, and a route to every server -------------------------------- */
{
  const V = await import(join(root, 'web', 'validate.js'));
  const { renderValue } = await import(join(root, 'web', 'config.js'));
  const { EDITS: Ed } = await import(join(root, 'web', 'state.js'));
  const kept = { ...S.VALUES };
  const base = { LAN_IP_ADDR: '192.168.1.1', LAN_SUBNET: '255.255.255.0', LAN_ENABLE_IP2: '0',
    LAN_IP_ADDR2: '', LAN_SUBNET2: '255.255.255.0', LAN_ROUTES: '', DNS_SERVERS: '' };
  const withS = (o) => { for (const k of Object.keys(base)) delete S.VALUES[k]; Object.assign(S.VALUES, base, o); };
  const srv = (name, v, o = {}) => { withS(o); return V.valueProblem(S.SCHEMA.find((r) => r.name === name), v); };
  ok(S.SCHEMA.find((r) => r.name === 'DNS_SERVERS').type === 'ipv4list3', 'the schema gives DNS_SERVERS the list check');

  /* POSIX_TZ_STRING: the zone check, its place on Services, and the settings row. */
  const tzRow = S.SCHEMA.find((r) => r.name === 'POSIX_TZ_STRING');
  ok(tzRow && tzRow.type === 'tzstr', 'the schema gives POSIX_TZ_STRING the tzstr check');
  const tzp = (v) => V.valueProblem(tzRow, v);
  ok(!tzp('') && !tzp('ICT-7') && !tzp('BRT3') && !tzp('IST-5:30') && !tzp('EST5EDT') && !tzp('CET-1CEST,M3.5.0,M10.5.0/3')
     && !tzp('A'.repeat(62) + '-7'), 'POSIX_TZ_STRING: empty and the usual zones pass');
  ok(tzp('ICT -7') && tzp('<-03>3') && tzp('ICT-7;x') && tzp('IC-7') && tzp('ICT') && tzp('-7') && tzp(':ICT-7')
     && tzp('A'.repeat(63) + '-7') && tzp('ICT-7\n'), 'POSIX_TZ_STRING: a space, brackets, a semicolon, a short name, no offset, a colon, too long and a newline are refused');
  ok(/letters/.test(tzp('<-03>3')), 'POSIX_TZ_STRING: the brackets message says to use letters');
  ok(SETT.some((r) => r.name === 'POSIX_TZ_STRING' && r.apply === 'live' && r.action === 'tz'),
     'POSIX_TZ_STRING is a live setting with the tz action');

  /* the three keys, an address on the stick subnet */
  ok(!srv('DNS_SERVERS', '192.168.1.2') && !srv('NTP_SERVER', '192.168.1.2:123') && !srv('SYSLOG_SERVER', '192.168.1.5:514'),
     'servers: an address on the management subnet is reachable');
  ok(/^No route to 8\.8\.8\.8: use an address on the stick subnet, or add a static route to it$/.test(srv('DNS_SERVERS', '8.8.8.8')),
     'servers: off the subnet with no route, the refusal says what to do');
  ok(/^No route to 10\.0\.0\.5:/.test(srv('SYSLOG_SERVER', '10.0.0.5:514')) && /^No route to 192\.0\.2\.1:/.test(srv('NTP_SERVER', '192.0.2.1')),
     'servers: the same for the host part of host:port');
  ok(/^No route to 8\.8\.4\.4:/.test(srv('DNS_SERVERS', '192.168.1.2 8.8.4.4')), 'servers: every entry of the list is judged');
  ok(['0.0.0.0', '0.1.2.3', '127.0.0.1', '224.0.0.1', '239.1.1.1', '255.255.255.255'].every((v) => /^\S+ cannot be a DNS server: use the address of a server on your network$/.test(srv('DNS_SERVERS', v, { LAN_ROUTES: 'default via 192.168.1.254' }))),
     'servers: 0.x, loopback, multicast and reserved are refused for DNS_SERVERS even with a default route');
  ok(!srv('DNS_SERVERS', '223.255.255.254', { LAN_ROUTES: 'default via 192.168.1.254' }), 'servers: 223 is the last usable first octet');
  /* a route covers it */
  ok(!srv('DNS_SERVERS', '10.1.2.3', { LAN_ROUTES: '10.0.0.0/8 via 192.168.1.3' }), 'servers: a LAN_ROUTES prefix covers an address in it');
  ok(!srv('DNS_SERVERS', '10.1.2.3', { LAN_ROUTES: '10.1.2.3/32 via 192.168.1.3' }), 'servers: a host route covers it');
  ok(srv('DNS_SERVERS', '11.1.2.3', { LAN_ROUTES: '10.0.0.0/8 via 192.168.1.3' }), 'servers: a prefix does not cover an address outside it');
  ok(!srv('NTP_SERVER', '203.0.113.9', { LAN_ROUTES: 'default via 192.168.1.254' }) && !srv('DNS_SERVERS', '1.1.1.1', { LAN_ROUTES: '0.0.0.0/0 via 192.168.1.254' }),
     'servers: a default route, spelt either way, covers everything');
  ok(srv('DNS_SERVERS', '10.1.2.3', { LAN_ROUTES: '10.0.0.0/8 via 192.168.1.3,10.0.0.0/8 via 192.168.1.4' }),
     'servers: routes the daemon would not accept cover nothing (a duplicate destination)');
  /* the stick itself, network, broadcast */
  ok(/Not the stick itself/.test(srv('DNS_SERVERS', '192.168.1.1')) && /Not the stick itself/.test(srv('NTP_SERVER', '192.168.1.1:123', { LAN_ROUTES: 'default via 192.168.1.254' })),
     'servers: not the address of the stick, a route or not');
  ok(/network or broadcast/.test(srv('DNS_SERVERS', '192.168.1.0')) && /network or broadcast/.test(srv('SYSLOG_SERVER', '192.168.1.255', { LAN_ROUTES: 'default via 192.168.1.254' })),
     'servers: not the network or broadcast address of the subnet');
  /* a mask other than /24, and the second subnet only while it is on */
  ok(!srv('DNS_SERVERS', '10.0.5.9', { LAN_IP_ADDR: '10.0.0.1', LAN_SUBNET: '255.255.0.0' }) && srv('DNS_SERVERS', '192.168.1.2', { LAN_IP_ADDR: '10.0.0.1', LAN_SUBNET: '255.255.0.0' }),
     'servers: the subnet is the one of the address and mask in force, not a fixed /24');
  ok(srv('DNS_SERVERS', '172.16.0.9', { LAN_IP_ADDR2: '172.16.0.1', LAN_ENABLE_IP2: '0' })
     && !srv('DNS_SERVERS', '172.16.0.9', { LAN_IP_ADDR2: '172.16.0.1', LAN_ENABLE_IP2: '1' }), 'servers: the second subnet counts only while it is on');
  ok(/Not the stick itself/.test(srv('DNS_SERVERS', '172.16.0.1', { LAN_IP_ADDR2: '172.16.0.1', LAN_ENABLE_IP2: '1' })), 'servers: nor the second address');
  /* a name needs DNS_SERVERS */
  ok(/^A host name needs a DNS server/.test(srv('NTP_SERVER', 'pool.ntp.org')) && /^A host name needs a DNS server/.test(srv('SYSLOG_SERVER', 'logs.lan:514')),
     'servers: a host name with no DNS_SERVERS is refused');
  ok(!srv('NTP_SERVER', 'pool.ntp.org', { DNS_SERVERS: '192.168.1.2' }) && !srv('SYSLOG_SERVER', 'logs.lan:514', { DNS_SERVERS: '192.168.1.2' }),
     'servers: a host name is accepted while DNS_SERVERS holds a server');
  /* the pending edits count, as the request body does on the daemon */
  withS({});
  Ed.set('DNS_SERVERS', '192.168.1.2');
  ok(!V.valueProblem(S.SCHEMA.find((r) => r.name === 'NTP_SERVER'), 'pool.ntp.org'), 'servers: a DNS_SERVERS edit in the same save lets a name through');
  Ed.set('DNS_SERVERS', '8.8.8.8');
  ok(V.valueProblem(S.SCHEMA.find((r) => r.name === 'NTP_SERVER'), 'pool.ntp.org'),
     'servers: a refused DNS_SERVERS edit is not counted on (the daemon does not write it)');
  Ed.clear();
  withS({ DNS_SERVERS: '192.168.1.2' });
  Ed.set('DNS_SERVERS', '8.8.8.8');
  ok(!V.valueProblem(S.SCHEMA.find((r) => r.name === 'NTP_SERVER'), 'pool.ntp.org'),
     'servers: a refused DNS_SERVERS edit leaves the stored servers for a name to rest on');
  Ed.clear();
  withS({ DNS_SERVERS: '192.168.1.2' });
  Ed.set('DNS_SERVERS', '');
  ok(V.valueProblem(S.SCHEMA.find((r) => r.name === 'NTP_SERVER'), 'pool.ntp.org'), 'servers: clearing DNS_SERVERS in the same save takes a name away');
  ok(!V.valueProblem(S.SCHEMA.find((r) => r.name === 'DNS_SERVERS'), ''), 'servers: clearing DNS_SERVERS is never refused, even with a name stored');
  Ed.clear();
  /* a route edit in the same save is read too (the daemon reads the body first) */
  withS({});
  Ed.set('LAN_ROUTES', '10.0.0.0/8 via 192.168.1.3');
  ok(!V.valueProblem(S.SCHEMA.find((r) => r.name === 'DNS_SERVERS'), '10.9.9.9'), 'servers: a route edited in the same save covers the server');
  Ed.clear();
  /* nothing is refused for the other keys */
  ok(!srv('LAN_ROUTES', 'default via 192.168.1.254', { NTP_SERVER: '8.8.8.8' }) && !srv('LAN_IP_ADDR2', '10.9.9.1', { SYSLOG_SERVER: '1.2.3.4' }),
     'servers: a route or an address that strands a stored server is not refused');

  /* the unusable ranges of NTP_SERVER and SYSLOG_SERVER, beside a default route */
  const dflt = { LAN_ROUTES: 'default via 192.168.1.254' };
  ok(['127.0.0.1', '0.1.2.3:123', '127.1.2.3'].every((v) => /^\S+ cannot be a time server: use the address of a server on your network$/.test(srv('NTP_SERVER', v, dflt))),
     'servers: NTP_SERVER refuses 0.x and loopback even with a default route');
  ok(['224.0.0.1:514', '255.255.255.255', '240.0.0.1'].every((v) => /^\S+ cannot be a log server: use the address of a server on your network$/.test(srv('SYSLOG_SERVER', v, dflt))),
     'servers: SYSLOG_SERVER refuses multicast and reserved even with a default route');
  ok(!srv('NTP_SERVER', '223.1.1.1:123', dflt) && !srv('SYSLOG_SERVER', '1.1.1.1', dflt), 'servers: ordinary addresses still pass with a default route');

  /* a route list the daemon refuses routes nothing */
  ok(/^No route to 10\.1\.2\.3/.test(srv('DNS_SERVERS', '10.1.2.3', { LAN_ROUTES: '10.0.0.0/8 via 172.16.0.1' })),
     'servers: a route whose gateway is off the subnet covers nothing');
  ok(/^No route to 8\.8\.8\.8/.test(srv('DNS_SERVERS', '8.8.8.8', { LAN_ROUTES: 'default via 192.168.1.1' })),
     'servers: a route whose gateway is the stick itself covers nothing');
  ok(!srv('DNS_SERVERS', '10.1.2.3', { LAN_ROUTES: '10.0.0.0/8 via 192.168.1.3' }), 'servers: and a good list still covers');

  /* /etc/config/lan-ip: the subnets cannot be judged, so nothing is refused on their account */
  {
    const fw = S.FW;
    S.FW = { ...(fw || {}), lanip_override: true };
    ok(!srv('DNS_SERVERS', '8.8.8.8') && !srv('NTP_SERVER', '192.0.2.1:123') && !srv('SYSLOG_SERVER', '192.168.1.1:514'),
       'servers: with the lan-ip override no server is refused on subnet grounds');
    ok(V.mgmtSubnets() === null && V.routeGatewayProblem('172.16.0.1') === null && !srv('LAN_ROUTES', 'default via 172.16.0.1'),
       'routes: with the lan-ip override a gateway is not judged against the subnets either');
    ok(/cannot be a DNS server/.test(srv('DNS_SERVERS', '127.0.0.1')), 'servers: the range check does not depend on the subnets');
    S.FW = { ...(fw || {}), lanip_override: false };
    ok(srv('DNS_SERVERS', '8.8.8.8') && V.mgmtSubnets() !== null, 'servers: without the override the same server is refused again');
    S.FW = fw;
  }

  /* the address trial: the daemon judges against the STORED addresses and routes */
  {
    V.setTrialProbe(() => true);
    const row = (n) => S.SCHEMA.find((r) => r.name === n);
    withS({});
    Ed.set('LAN_ROUTES', '10.0.0.0/8 via 192.168.1.3');
    const why = V.valueProblem(row('DNS_SERVERS'), '10.9.9.9');
    ok(/reachable only through the route or address you are editing.*save them first \(Try, then Keep\)/.test(why),
       'trial: a server that needs an edited route says to save the route first');
    ok(/^No route to 192\.0\.2\.1/.test(V.valueProblem(row('NTP_SERVER'), '192.0.2.1')), 'trial: an edited route that does not help changes nothing');
    Ed.clear();
    withS({ LAN_ROUTES: '10.0.0.0/8 via 192.168.1.3' });
    ok(!V.valueProblem(row('DNS_SERVERS'), '10.9.9.9'), 'trial: a stored route covers the server, as the daemon sees it');
    Ed.set('LAN_ROUTES', '');
    ok(!V.valueProblem(row('DNS_SERVERS'), '10.9.9.9'), 'trial: removing the route in the same save does not strand the server yet (the daemon reads the stored one)');
    Ed.clear();
    withS({});
    Ed.set('LAN_IP_ADDR', '10.0.0.1');
    Ed.set('LAN_SUBNET', '255.255.0.0');
    ok(/reachable only through the route or address you are editing/.test(V.valueProblem(row('SYSLOG_SERVER'), '10.0.5.9:514')),
       'trial: a server on an edited address subnet says to save the address first');
    Ed.clear();
    V.setTrialProbe(() => false);
    Ed.set('LAN_ROUTES', '10.0.0.0/8 via 192.168.1.3');
    ok(!V.valueProblem(row('DNS_SERVERS'), '10.9.9.9'), 'no trial: the edited route covers it in the same save, as before');
    Ed.clear();
  }

  /* the warning under the field */
  const warn = (name, o) => { withS(o); return V.serverWarning(name); };
  ok(warn('NTP_SERVER', { NTP_SERVER: '192.168.1.2' }) === null && warn('DNS_SERVERS', { DNS_SERVERS: '192.168.1.2' }) === null
     && warn('NTP_SERVER', {}) === null && warn('LAN_ROUTES', { LAN_ROUTES: 'default via 192.168.1.254' }) === null,
     'warning: a fine stored server, an empty one and another key give none');
  ok(/^No route to 8\.8\.8\.8/.test(warn('NTP_SERVER', { NTP_SERVER: '8.8.8.8' })), 'warning: a stored server with no route is named');
  ok(/^A host name needs a DNS server/.test(warn('SYSLOG_SERVER', { SYSLOG_SERVER: 'logs.lan' })), 'warning: a stored name with no DNS_SERVERS is said');
  ok(/^No route to 8\.8\.8\.8/.test(warn('DNS_SERVERS', { DNS_SERVERS: '192.168.1.2 8.8.8.8' })), 'warning: a stored DNS server with no route is said');
  ok(warn('DNS_SERVERS', { DNS_SERVERS: '10.1.1.1', LAN_ROUTES: '10.0.0.0/8 via 192.168.1.3' }) === null
     && /No route/.test(warn('DNS_SERVERS', { DNS_SERVERS: '10.1.1.1', LAN_ROUTES: '' })), 'warning: it follows the routes');
  Ed.set('NTP_SERVER', '192.168.1.9');
  ok(warn('NTP_SERVER', { NTP_SERVER: '8.8.8.8' }) !== null, 'warning: it judges the stored value, not a pending edit');
  Ed.clear();

  /* drawn on the page */
  withS({ NTP_SERVER: '8.8.8.8' });
  const drawn = textOf(renderValue(S.SCHEMA.find((r) => r.name === 'NTP_SERVER'), '8.8.8.8'));
  ok(/The saved value cannot be used now\. No route to 8\.8\.8\.8/.test(drawn), 'the NTP_SERVER field shows the warning for a stored server with no route');
  withS({ NTP_SERVER: '192.168.1.2' });
  ok(!/cannot be used now/.test(textOf(renderValue(S.SCHEMA.find((r) => r.name === 'NTP_SERVER'), '192.168.1.2'))), 'and none for a fine one');
  /* the key is a service restart through the dns action */
  ok(SETT.find((r) => r.name === 'DNS_SERVERS').action === 'dns' && SETT.find((r) => r.name === 'DNS_SERVERS').apply === 'restart',
     'DNS_SERVERS is class restart, action dns');
  Object.assign(S.VALUES, kept);
  for (const k of Object.keys(base)) if (!(k in kept)) delete S.VALUES[k];
}

/* --- the management VLAN: MGMT_VLAN and MGMT_VLAN_ADDR -------------------------- */
{
  const V = await import(join(root, 'web', 'validate.js'));
  const { renderAll, renderValue } = await import(join(root, 'web', 'config.js'));
  const { EDITS: Ed } = await import(join(root, 'web', 'state.js'));
  const kept = { ...S.VALUES };
  const keptFW = S.FW;
  const base = { LAN_IP_ADDR: '192.168.1.1', LAN_SUBNET: '255.255.255.0', LAN_ENABLE_IP2: '0',
    LAN_IP_ADDR2: '', LAN_SUBNET2: '255.255.255.0', LAN_ROUTES: '', DNS_SERVERS: '', MGMT_VLAN: '', MGMT_VLAN_ADDR: '' };
  const withS = (o) => { for (const k of Object.keys(base)) delete S.VALUES[k]; Object.assign(S.VALUES, base, o); };
  const rowOf = (n) => S.SCHEMA.find((r) => r.name === n);
  /* One key judged beside the other as one request would carry them. */
  const pair = (vid, addr, o = {}) => {
    withS(o);
    Ed.clear();
    Ed.set('MGMT_VLAN', vid);
    Ed.set('MGMT_VLAN_ADDR', addr);
    const r = [V.valueProblem(rowOf('MGMT_VLAN'), vid), V.valueProblem(rowOf('MGMT_VLAN_ADDR'), addr)];
    Ed.clear();
    return r;
  };
  ok(rowOf('MGMT_VLAN').type === 'vlanid' && rowOf('MGMT_VLAN_ADDR').type === 'cidr4host', 'the schema gives the VLAN keys their own types');

  /* the same as network.sh vlan_parse */
  ok(pair('100', '192.168.40.2/30').every((x) => x === null), 'vlan: a VID and a host address on another network are fine');
  ok(pair('2', '10.9.9.9/8').every((x) => x === null) && pair('4094', '172.16.0.5/16').every((x) => x === null),
     'vlan: 2 and 4094 are the ends, /8 and /16 are fine beside a /24');
  ok(pair('', '').every((x) => x === null) && pair('0', '').every((x) => x === null) && pair('0', '192.168.1.5/24').every((x) => x === null),
     'vlan: off is empty or 0, and then nothing else is judged');
  ok(pair('', '192.168.1.5/24')[1] === null, 'vlan: an address that overlaps br0 is not judged while the VLAN is off (as network.sh reads it)');
  ok(/^the management VLAN needs its address/.test(pair('100', '')[0]) && /^the management VLAN needs its address/.test(pair('100', '')[1]),
     'vlan: a VID with no address is refused on both fields, and says what to do');
  ok(/^the management VLAN needs its address/.test(pair('100', '192.168.40.2')[0]), 'vlan: an address with no length counts as no address');
  ok(/overlaps the management subnet 192\.168\.1\.0: pick another network$/.test(pair('100', '192.168.1.5/24')[1]),
     'vlan: the same network as br0 is refused, naming it');
  ok(pair('100', '192.168.0.9/16')[1] !== null && pair('100', '192.168.1.200/25')[1] !== null,
     'vlan: a wider and a narrower network containing or inside br0 overlap too');
  ok(pair('100', '192.168.2.5/24')[1] === null && pair('100', '192.168.1.5/24', { LAN_IP_ADDR: '10.0.0.1' })[1] === null,
     'vlan: the next /24 is clear, and so is the old one once br0 moved');
  const two = { LAN_ENABLE_IP2: '1', LAN_IP_ADDR2: '172.20.0.1', LAN_SUBNET2: '255.255.0.0' };
  ok(/overlaps the second management subnet 172\.20\.0\.0/.test(pair('100', '172.20.5.5/24', two)[1]),
     'vlan: the second management subnet is kept clear while it is on');
  ok(pair('100', '172.20.5.5/24', { ...two, LAN_ENABLE_IP2: '0' })[1] === null, 'vlan: and not while it is off');
  ok(pair('100', '172.20.5.5/24', { ...two, LAN_SUBNET2: '255.255.0.255' })[1] === null
     && pair('100', '172.20.5.5/24', { ...two, LAN_IP_ADDR2: '172.20.0.0' })[1] === null,
     'vlan: a second address network.sh would not use (bad mask, network address) keeps nothing out');
  ok(pair('100', '172.20.5.5/24', { ...two, LAN_SUBNET2: '' })[1] === null && pair('100', '172.20.0.9/24', { ...two, LAN_IP_ADDR2: '172.20.0.1', LAN_SUBNET2: '' })[1] !== null,
     'vlan: an empty second mask is /24, as network.sh defaults it');
  withS({ LAN_ROUTES: '' });
  S.FW = { ...S.FW, lanip_override: true };
  ok(pair('100', '192.168.1.5/24')[1] === null, 'vlan: with /etc/config/lan-ip the subnets cannot be judged, so no refusal on that ground');
  S.FW = { ...S.FW, lanip_override: false };
  /* The address trial keeps the LAN keys out of the request: the stored ones are judged. */
  withS({});
  Ed.set('LAN_IP_ADDR', '192.168.40.1');
  Ed.set('MGMT_VLAN', '100');
  Ed.set('MGMT_VLAN_ADDR', '192.168.40.2/30');
  ok(V.valueProblem(rowOf('MGMT_VLAN_ADDR'), '192.168.40.2/30', { get: (k) => (Ed.has(k) ? Ed.get(k) : S.VALUES[k]), trial: false }) !== null
     && V.valueProblem(rowOf('MGMT_VLAN_ADDR'), '192.168.40.2/30', { get: (k) => (Ed.has(k) ? Ed.get(k) : S.VALUES[k]), trial: true }) === null,
     'vlan: with the address trial the pending LAN address is not what the daemon judges against');
  Ed.clear();

  /* fields */
  ok(V.vlanVid('') === 0 && V.vlanVid('0') === 0 && V.vlanVid('2') === 2 && V.vlanVid('4094') === 4094
     && ['1', '4095', '00', '02', '10000', '-1', 'x', ' 5', '5 '].every((v) => V.vlanVid(v) === null), 'vlan: the VID reads as network.sh reads it');
  ok(/^must be a VLAN ID from 2 to 4094/.test(V.valueProblem(rowOf('MGMT_VLAN'), '4095')), 'vlan: a bad VID says what is allowed');
  ok(/^the length must be 8 to 30/.test(V.valueProblem(rowOf('MGMT_VLAN_ADDR'), '192.168.40.2/31'))
     && /network or broadcast address/.test(V.valueProblem(rowOf('MGMT_VLAN_ADDR'), '192.168.40.3/30'))
     && /^must be an address and prefix length/.test(V.valueProblem(rowOf('MGMT_VLAN_ADDR'), 'nonsense')),
     'vlan: a bad address says what is wrong with it');

  /* a saved VLAN the stick turned off after an address change */
  withS({ MGMT_VLAN: '100', MGMT_VLAN_ADDR: '192.168.40.2/30' });
  ok(V.mgmtVlanWarning('MGMT_VLAN_ADDR') === null && V.mgmtVlanWarning('MGMT_VLAN') === null, 'vlan: a fine saved pair shows no warning');
  withS({ MGMT_VLAN: '100', MGMT_VLAN_ADDR: '192.168.40.2/30', LAN_IP_ADDR: '192.168.40.1', LAN_SUBNET: '255.255.255.0' });
  ok(/^The saved management VLAN is off in the stick now: .*overlaps the management subnet 192\.168\.40\.0/.test(V.mgmtVlanWarning('MGMT_VLAN_ADDR')),
     'vlan: a management address moved onto the VLAN network is said under the VLAN address');
  S.FW = { ...S.FW, mgmt_vlan: true };
  ok(/saved management VLAN is off/.test(textOf(renderValue(rowOf('MGMT_VLAN_ADDR'), '192.168.40.2/30'))), 'vlan: and drawn on the field');
  withS({});
  ok(V.mgmtVlanWarning('MGMT_VLAN_ADDR') === null, 'vlan: no warning while the VLAN is off');

  /* a VLAN the OLT uses for a service: the driver list, from /api/firmware */
  S.FW = { ...S.FW, service_vids: '2,100-110,4000' };
  ok(/^VLAN 2 is used by the OLT for a service: pick another VLAN ID$/.test(pair('2', '192.168.40.2/30')[0])
     && /^VLAN 2 is used by the OLT/.test(pair('2', '192.168.40.2/30')[1]),
     'vlan: a VID the OLT uses is refused on both fields, and says why');
  ok([100, 105, 110, 4000].every((v) => /is used by the OLT for a service/.test(pair(String(v), '192.168.40.2/30')[0])),
     'vlan: the ends and the inside of a range, and the last entry, are refused');
  ok(['3', '20', '99', '111', '3999', '4001'].every((v) => pair(v, '192.168.40.2/30').every((x) => x === null)),
     'vlan: a VID next to the entries is fine, 2 is not 20');
  ok(pair('0', '').every((x) => x === null) && pair('', '').every((x) => x === null), 'vlan: off is never refused for it');
  S.FW = { ...S.FW, mgmt_vlan_clash: 100 };
  ok(pair('100', '192.168.40.2/30').every((x) => x === null) && /^VLAN 105 is used by the OLT/.test(pair('105', '192.168.40.2/30')[0]),
     'vlan: the VID the stick already keeps out is not refused (network.sh leaves it alone), another one of the list is');
  delete S.FW.mgmt_vlan_clash;
  S.FW = { ...S.FW, service_vids: '' };
  ok(pair('2', '192.168.40.2/30').every((x) => x === null), 'vlan: an empty list refuses nothing');
  S.FW = { ...S.FW, service_vids: 'junk,,x-y,2-' };
  ok(pair('2', '192.168.40.2/30').every((x) => x === null), 'vlan: a list that cannot be read refuses nothing');
  delete S.FW.service_vids;
  ok(pair('2', '192.168.40.2/30').every((x) => x === null), 'vlan: an older confd that does not say refuses nothing');
  ok(V.vidInList('2,100-110', 2) && V.vidInList('2,100-110', 105) && !V.vidInList('2,100-110', 20) && !V.vidInList('2,100-110', 111)
     && !V.vidInList('', 2) && !V.vidInList(undefined, 2), 'vlan: the list reads as the daemon reads it');
  S.FW = { ...S.FW, mgmt_vlan: true, mgmt_vlan_clash: 100 };
  withS({ MGMT_VLAN: '100', MGMT_VLAN_ADDR: '192.168.40.2/30' });
  ok(/^Suspended now: the OLT uses VLAN 100 for a service/.test(V.mgmtVlanSuspended('MGMT_VLAN')) && V.mgmtVlanSuspended('MGMT_VLAN_ADDR') === null,
     'vlan: the VLAN ID says when the stick keeps the VLAN off for a service');
  ok(/Suspended now: the OLT uses VLAN 100/.test(textOf(renderValue(rowOf('MGMT_VLAN'), '100'))), 'vlan: and it is drawn on the field');
  S.FW = { ...S.FW, mgmt_vlan_clash: 0 };
  ok(V.mgmtVlanSuspended('MGMT_VLAN') === null && !/Suspended now/.test(textOf(renderValue(rowOf('MGMT_VLAN'), '100'))), 'vlan: nothing when it is not suspended');
  delete S.FW.mgmt_vlan_clash;
  withS({});

  /* LAN_ROUTES with a gateway on the management VLAN network (odi-oss#457):
     judged like the second subnet, only while the VLAN is configured, as
     network.sh vlan_cfg does. */
  {
    const vctx = (o) => ({ trial: false, lanipOverride: false,
      get: (k) => ({ ...base, MGMT_VLAN: '2104', MGMT_VLAN_ADDR: '192.168.2.254/24', ...o })[k] });
    const rtv = (v, o = {}) => V.valueProblem({ name: 'LAN_ROUTES', type: 'routes' }, v, vctx(o));
    const gw = 'default via 192.168.2.150';
    ok(rtv(gw) === null && rtv('10.0.0.0/8 via 192.168.2.150,default via 192.168.1.254') === null,
       'vlan routes: a gateway on the VLAN network is fine while the VLAN is configured, beside one on the first subnet');
    ok(/not inside 192\.168\.1\.0\/24 or 192\.168\.2\.0\/24/.test(rtv('default via 10.9.9.9')),
       'vlan routes: a gateway outside says the VLAN network is one of the subnets');
    ok(/not inside 192\.168\.1\.0\/24, the management subnet/.test(rtv(gw, { MGMT_VLAN: '' })) && /not inside/.test(rtv(gw, { MGMT_VLAN: '0' }))
       && /not inside/.test(rtv(gw, { MGMT_VLAN_ADDR: '' })) && /not inside/.test(rtv(gw, { MGMT_VLAN: '4095' })),
       'vlan routes: the same gateway is refused with the VLAN off, with no VLAN address, or with a VID out of range');
    ok(/not inside/.test(rtv(gw, { MGMT_VLAN_ADDR: '192.168.2.254' })) && /not inside/.test(rtv(gw, { MGMT_VLAN_ADDR: '192.168.2.254/31' })),
       'vlan routes: an address the VLAN would be turned off for does not make a subnet');
    ok(/not inside/.test(rtv('default via 192.168.1.9', { LAN_IP_ADDR: '10.9.9.1', MGMT_VLAN_ADDR: '10.9.9.254/24' }))
       && /not inside/.test(rtv('default via 10.9.9.9', { MGMT_VLAN_ADDR: '192.168.1.254/24' })),
       'vlan routes: a VLAN network that overlaps the first subnet is not one (network.sh turns the VLAN off)');
    const sec = (en) => ({ LAN_ENABLE_IP2: en, LAN_IP_ADDR2: '10.9.1.1', LAN_SUBNET2: '255.255.255.0', MGMT_VLAN_ADDR: '10.9.0.254/16' });
    ok(/not inside/.test(rtv('default via 10.9.200.9', sec('1'))) && rtv('default via 10.9.200.9', sec('0')) === null,
       'vlan routes: a VLAN network that overlaps the second subnet is not one, only while the second is on');
    ok(/stick itself/.test(rtv('default via 192.168.2.254')) && /network or broadcast/.test(rtv('default via 192.168.2.255'))
       && /network or broadcast/.test(rtv('default via 192.168.2.0')),
       'vlan routes: the VLAN address of the stick and the network and broadcast addresses are not gateways');
    ok(/network the stick is on/.test(rtv('192.168.2.0/24 via 192.168.1.9')) && /network the stick is on/.test(rtv('192.168.1.0/24 via 192.168.2.9'))
       && rtv('192.168.2.0/24 via 192.168.1.9', { MGMT_VLAN: '' }) === null && rtv('192.168.2.0/25 via 192.168.1.9') === null
       && rtv('10.0.0.0/8 via 192.168.2.9') === null && rtv('default via 192.168.2.9') === null,
       'vlan routes: a destination that is the VLAN network, or a management subnet, is refused (same address and length)');
    ok(rtv(gw, { LAN_IP_ADDR: 'x' }) === null, 'vlan routes: while an address is not usable the gateway is not judged');
    /* a server on the VLAN network is reachable, only while it is configured */
    ok(V.serverReachProblem(0xc0a8020a, vctx({})) === null && /No route/.test(V.serverReachProblem(0xc0a8020a, vctx({ MGMT_VLAN: '' }))),
       'vlan routes: a server on the VLAN network is reachable only while the VLAN is configured');
    ok(/Not the stick itself/.test(V.serverReachProblem(0xc0a802fe, vctx({}))),
       'vlan routes: the VLAN address of the stick is not a server');
    /* turning the VLAN off, or moving its network, with stored routes that need it */
    const held = (o = {}) => vctx({ LAN_ROUTES: gw, ...o });
    ok(/would be turned off.*not inside.*change or remove those routes first/.test(V.keyRuleProblem('MGMT_VLAN', '', held()))
       && /would be turned off/.test(V.keyRuleProblem('MGMT_VLAN', '0', held()))
       && /would be turned off/.test(V.keyRuleProblem('MGMT_VLAN_ADDR', '172.16.5.5/16', held()))
       && V.keyRuleProblem('MGMT_VLAN', '2104', held()) === null,
       'vlan routes: removing the VLAN or moving its network under a stored route that needs it is refused first');
    ok(V.keyRuleProblem('MGMT_VLAN', '2105', held()) === null && V.keyRuleProblem('MGMT_VLAN_ADDR', '192.168.2.253/24', held()) === null,
       'vlan routes: a new VID, or another address on the same network, keeps the routes valid');
    ok(V.keyRuleProblem('MGMT_VLAN', '', vctx({ LAN_ROUTES: 'default via 192.168.1.254' })) === null
       && V.keyRuleProblem('MGMT_VLAN', '', vctx({ LAN_ROUTES: '' })) === null,
       'vlan routes: with no stored route that needs the VLAN it can be removed');
    ok(!/turned off/.test(V.mgmtVlanWarning('MGMT_VLAN_ADDR', (k) => ({ ...base, MGMT_VLAN: '2104', MGMT_VLAN_ADDR: '192.168.2.254/24', LAN_ROUTES: gw })[k]) || ''),
       'vlan routes: the saved-VLAN warning is about the VLAN, not the routes');
  }

  /* a page opened over the VLAN */
  withS({ MGMT_VLAN: '100', MGMT_VLAN_ADDR: '192.168.40.2/30' });
  ok(V.onMgmtVlan('192.168.40.2') && V.onMgmtVlan('192.168.40.1') && !V.onMgmtVlan('192.168.1.1') && !V.onMgmtVlan('stick.lan'),
     'vlan: a page address inside the VLAN network is a connection over the VLAN');
  withS({ MGMT_VLAN: '', MGMT_VLAN_ADDR: '192.168.40.2/30' });
  ok(!V.onMgmtVlan('192.168.40.2'), 'vlan: with the VLAN off no connection is over it');

  /* where it is drawn, and only on an image that has it */
  withS({});
  for (const r of SETT) S.SETTINGS[r.name] = r;
  S.FW = { ...S.FW, mgmt_vlan: true };
  renderAll();
  const net = allText('#set-network');
  ok(/Management VLAN/.test(net) && /Address on the management VLAN/.test(net) && net.indexOf('Static routes') < net.indexOf('Management VLAN'),
     'the VLAN keys are on Config > Network, after the static routes');
  ok(tagsOf('#set-network').filter((t) => t === 'Live').length >= 2, 'and carry the Live class');
  S.FW = { ...S.FW, mgmt_vlan: false };
  renderAll();
  ok(!/Management VLAN/.test(allText('#set-network')) && !/MGMT_VLAN/.test(allText('#sections')),
     'an image without the switch parameter is not offered them, on Config or among the stock keys');
  S.FW = { ...S.FW };
  delete S.FW.mgmt_vlan;
  renderAll();
  ok(!/Management VLAN/.test(allText('#set-network')), 'and an older confd that does not say is the same as no');
  S.FW = keptFW;
  renderAll();
  ok(SETT.find((r) => r.name === 'MGMT_VLAN').apply === 'live' && SETT.find((r) => r.name === 'MGMT_VLAN').action === 'mgmt-vlan'
     && SETT.find((r) => r.name === 'MGMT_VLAN_ADDR').action === 'mgmt-vlan', 'the VLAN keys are class live, action mgmt-vlan');
  for (const k of Object.keys(S.SETTINGS)) delete S.SETTINGS[k];
  renderAll();
  Object.assign(S.VALUES, kept);
  for (const k of Object.keys(base)) if (!(k in kept)) delete S.VALUES[k];
  Ed.clear();
}

/* --- restore: the order the keys are written in -------------------------- */
{
  const { orderPairs } = await import(join(root, 'web', 'restore.js'));
  const keys = (l) => orderPairs(l.map((k) => [k, ''])).map(([k]) => k).join(' ');
  ok(keys(['NTP_SERVER', 'WAN_MODE', 'SYSLOG_SERVER', 'DNS_SERVERS', 'LAN_ROUTES', 'LAN_IP_ADDR', 'LOID'])
     === 'LAN_ROUTES LAN_IP_ADDR DNS_SERVERS NTP_SERVER SYSLOG_SERVER WAN_MODE LOID',
     'restore order: addresses and routes, then DNS_SERVERS, then the other servers, then the rest in file order');
  ok(keys(['A', 'B', 'C']) === 'A B C' && keys([]) === '', 'restore order: keys with no dependency keep the file order');
  ok(keys(['MGMT_VLAN_ADDR', 'DNS_SERVERS', 'MGMT_VLAN', 'LAN_SUBNET', 'LAN_IP_ADDR', 'WAN_MODE'])
     === 'LAN_SUBNET LAN_IP_ADDR MGMT_VLAN_ADDR MGMT_VLAN DNS_SERVERS WAN_MODE',
     'restore order: the management VLAN pair after the addresses, before the servers');
  const many = ['K1', 'K2', 'K3', 'K4', 'K5', 'K6', 'K7', 'K8', 'K9', 'K10', 'K11', 'K12', 'K13', 'SYSLOG_SERVER', 'NTP_SERVER', 'DNS_SERVERS',
    'LAN_SUBNET2', 'LAN_IP_ADDR2', 'LAN_ENABLE_IP2', 'LAN_SUBNET', 'LAN_IP_ADDR', 'LAN_ROUTES', 'MGMT_VLAN', 'MGMT_VLAN_ADDR'];
  const first12 = orderPairs(many.map((k) => [k, ''])).slice(0, 12).map(([k]) => k);
  ok(['LAN_ROUTES', 'DNS_SERVERS', 'NTP_SERVER', 'SYSLOG_SERVER', 'MGMT_VLAN', 'MGMT_VLAN_ADDR'].every((k) => first12.includes(k)) && first12.includes('LAN_IP_ADDR2'),
     'restore order: every key a server depends on lands in the first batch of twelve, with the servers and the VLAN pair');
}

/* --- the Phone view: the parser of `omcicli voip` ---------------------- */
{
  const { parseVoip } = await import(join(root, 'web', 'phone.js'));
  const masked = [
    'port 0x201 (voice CTP 0x1)',
    '  sip user 0x1: aor MASKED, display name MASKED',
    '  sip user login 0x3: username MASKED, password set (8 bytes), realm example.net',
    '  sip agent 0x1',
    '    proxy sip:proxy.example.net',
    '    registrar registrar.example.net',
    '    port 5060/udp',
    '    expiry 3600 s',
    '  media profile 0x1: codecs PCMU/20ms PCMA/20ms, dtmf out of band',
    '    rtp ports 50000-50100 dscp 46',
    '  voice vlan 100 priority 5 (IP host 0x1)',
    '  line status config done (14)',
  ].join('\n');
  const v = parseVoip(masked);
  const rows = Object.fromEntries(v.ports[0].rows);
  ok(v.ports.length === 1 && v.ports[0].status === 'config done (14)', 'phone: one port, its line status');
  ok(rows['SIP user'] === 'MASKED' && rows.Password === 'set (8 bytes)' && rows.Realm === 'example.net',
     'phone: the masked user and password are shown as printed');
  ok(rows.Proxy === 'sip:proxy.example.net' && rows.Registrar === 'registrar.example.net' && rows['SIP port'] === '5060/udp',
     'phone: proxy, registrar and port');
  ok(rows.Codecs === 'PCMU/20ms PCMA/20ms' && rows['Voice VLAN'] === '100 priority 5 (IP host 0x1)',
     'phone: codecs and the voice VLAN');
  ok(!('Other' in rows), 'phone: every line of the output is understood');
  ok(parseVoip('no voice provisioned\n').none === true, 'phone: no voice provisioned');
  const sec = parseVoip('port 0x201 (voice CTP 0x1)\n  sip user login 0x3: username u, ok, password p, w, realm r.net\n');
  ok(Object.fromEntries(sec.ports[0].rows).Password === 'p, w', 'phone: a password with a comma is kept whole');
}


/* --- the setup wizard ---------------------------------------------------- */
{
  const wz = await import(join(root, 'web', 'wizard.js'));
  const { lineFacts } = await import(join(root, 'web', 'status.js'));
  const { W } = wz;
  wz.wireWizard();
  const keepFetch = globalThis.fetch;
  const keepS = { V: S.VALUES, SET: S.SETTINGS, FW: S.FW };
  const diag = (state, rx, los) => 'RTK.0> pon get transceiver rx-power\n  Rx Power          : ' + rx + ' dBm\n'
    + 'RTK.0> gpon get onu-state\n  Operation State(' + state + ')\n'
    + 'RTK.0> gpon get alarm-status\n  LOS Alarm         : ' + (los ? 'asserted' : 'clear') + '\n  LOF Alarm         : clear\n';

  /* What a stick configured by hand holds: every key the wizard reads. */
  const HELD = {
    GPON_SN: 'ODIX00000001', GPON_PLOAM_PASSWD: '31323334353637383930', LOID: 'oldloid', LOID_OLD: 'oldloid',
    LOID_PASSWD: 'oldpw', LOID_PASSWD_OLD: 'oldpw', VLAN_CFG_TYPE: '1', VLAN_MANU_MODE: '1',
    VLAN_MANU_TAG_VID: '110', VLAN_MANU_TAG_PRI: '3',
  };
  const KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGxJq2sL3o5p8Qh1u7v9wXyZaBcDeFgHiJkLmNoPqRsT laptop';
  const KEY2 = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIKkKkKkKkKkKkKkKkKkKkKkKkKkKkKkKkKkKkKkKkKkK desk';
  let INSTALLED = [];
  let calls = [];
  let sw = {};
  /* What /api/apply answers, live and full; null is a plain success. A
     status other than 200 goes with it. GATE, while set, holds the switch
     writes (the marker) until it resolves. */
  let APPLY = { live: null, full: null };
  let GATE = null;
  /* The side of confd: DEFAULT while admin:admin is in force (it then adds
     no key, as confd does). */
  let DEFAULT = false;
  let VLAN_RUNS = 'vlan mode   1\n';
  let SERVICES = '';
  let STATE = 'O5';
  let GEMS = '';
  let MIB_SYNC = 5;
  let RESETS = '';
  globalThis.fetch = async (path, init = {}) => {
    const [key] = String(path).split('?');
    const method = init.method || 'GET';
    const body = init.body || '';
    calls.push({ key, method, body, auth: (init.headers || {}).Authorization });
    const ans = (j, status = 200) => ({ ok: status === 200, status, json: async () => j });
    if (key === '/api/switch' && method === 'POST') {
      if (GATE) await GATE;
      const f = new URLSearchParams(body);
      sw[f.get('name')] = f.get('on') === '1';
      S.FW.switches = { ...S.FW.switches, [f.get('name')]: f.get('on') === '1' };
      return ans({ ok: true, on: f.get('on') === '1' });
    }
    if (key === '/api/config') {
      const f = [...new URLSearchParams(body).keys()].filter((k) => k !== '_confirm');
      return ans({ results: f.map((name) => ({ name, ok: true, value: 'x' })), needs: ['omci'],
                   interrupts: f.some((k) => !k.startsWith('VLAN_')) });
    }
    if (key === '/api/values') {
      const last = calls.filter((c) => c.key === '/api/config').pop();
      return ans({ ...HELD, ...(last ? Object.fromEntries(new URLSearchParams(last.body)) : {}) });
    }
    if (key === '/api/apply') {
      const live = new URLSearchParams(body).get('what') === 'omci-live';
      const a = (live ? APPLY.live : APPLY.full) || { ok: true, output: 'secret-looking output' };
      return ans(a, a.status || 200);
    }
    if (key === '/api/password') {
      DEFAULT = false;
      return ans({ ok: true });
    }
    if (key === '/api/firmware' && method === 'GET') return ans({ ...S.FW, defaultauth: DEFAULT });
    if (key === '/api/sshkeys' && method === 'GET' && INSTALLED === null) return ans({ ok: false, error: 'authorized_keys is larger than confd can hold (4 KB); edit it over ssh' });
    if (key === '/api/sshkeys' && method === 'GET') return ans({ path: 'x', keys: INSTALLED.map((line, i) => ({ i, line })) });
    if (key === '/api/sshkeys') {
      const line = new URLSearchParams(body).get('key');
      if (DEFAULT) return ans({ ok: false, error: 'refused: the built-in admin:admin is in force (no password was set, or this is a safe-mode boot). Set a password under System, Access, or reboot out of the safe mode.' }, 403);
      if (INSTALLED.includes(line)) return ans({ ok: false, error: 'that key is already in the file' });
      INSTALLED.push(line);
      return ans({ ok: true });
    }
    if (key === '/api/status') return ans({ raw: diag(STATE, '-18.42', false) });
    if (key === '/api/omci') return ans({ ok: true, raw: /cmd=services/.test(path) ? SERVICES : /cmd=vlan/.test(path) ? VLAN_RUNS
      : /cmd=state/.test(path) ? `onu state  : O5\nmib sync   : ${MIB_SYNC}\n${RESETS}` : /me=268/.test(path) ? GEMS : '' });
    return keepFetch(path, init);
  };
  const posts = (k) => calls.filter((c) => c.key === k && c.method === 'POST');
  const reset = (fw = {}) => {
    calls = [];
    sw = {};
    INSTALLED = [];
    APPLY = { live: null, full: null };
    GATE = null;
    S.FW = { switches: { 'omci-identity.on': false, 'confd.setup': false }, defaultauth: false, outer_vid: true, ...fw };
    DEFAULT = S.FW.defaultauth;
    S.VALUES = { ...HELD };
    S.SETTINGS = Object.fromEntries(SETT.map((r) => [r.name, r]));
    Object.assign(W, { open: false, autoTried: false, marking: false, phase: 'edit' });
  };
  const all = (n, pred, out = []) => {
    if (pred(n)) out.push(n);
    for (const c of n.children || []) all(c, pred, out);
    return out;
  };
  const byId = (id) => all(doc.querySelector('#wizard-body'), (n) => n.id === id)[0];
  const type = (id, v) => { const i = byId(id); i.value = v; i.oninput(); };
  const body = () => textOf(doc.querySelector('#wizard-body'));
  const title = () => doc.querySelector('#wizard-title').textContent;
  const click = (id) => doc.querySelector(id).onclick();
  const tick = () => new Promise((r) => setTimeout(r, 0));
  const html = readFileSync(join(root, 'web', 'index.html'), 'utf8');

  /* the rule, as a pure decision */
  const st = (marker) => ({ FW: { switches: { 'confd.setup': marker } } });
  const L = (state, rx, los) => lineFacts(diag(state, rx, los));
  ok(wz.decide(L('O1', '-18.4', false), st(false)) === 'open', 'wizard rule: no marker, light, not O5 opens');
  ok(wz.decide(L('O3', '-18.4', false), st(false)) === 'open', 'wizard rule: any state short of O5 opens');
  ok(wz.decide(L('O1', '-18.4', true), st(false)) === 'none', 'wizard rule: LOS does not open it');
  ok(wz.decide(L('O1', '-45.00', false), st(false)) === 'none', 'wizard rule: no light (below the receive scale) does not open it');
  /* What diag answered on an odi-oss v1.18.1 stick with no fibre: only O5 is
     called "Operation State", every other state goes by its own name. */
  const dark = lineFacts('RTK.0> gpon get onu-state\nONU state: Initial State(O1) \n\r'
    + 'RTK.0> gpon get alarm-status\nAlarm LOS, status: occur\nAlarm LOF, status: occur\nAlarm LOM, status: occur\n'
    + 'Alarm SF, status: clear\nAlarm SD, status: clear\n% TX Too Long, TX Mismatch: not tracked by odi_gpon\n'
    + 'RTK.0> pon get transceiver rx-power\nRx Power: -inf  dBm\n');
  ok(dark.state === 'O1' && dark.los === true && dark.rx === null,
     'line facts: a dark fibre reads O1, LOS and no receive level');
  ok(['Standby State(O2)', 'Serial Number State(O3)', 'Ranging State(O4)', 'Operation State(O5)', 'POPUP State(O6)',
    'Emergency Stop State(O7)'].every((n, i) => lineFacts('RTK.0> gpon get onu-state\nONU state: ' + n + ' \n\r').state === 'O' + (i + 2)),
     'line facts: every ONU state is read by the name diag gives it');
  ok(wz.decide(lineFacts('RTK.0> gpon get onu-state\n  Initial State(O1)\n'), st(false)) === 'none',
     'wizard rule: no receive reading is not light');
  ok(wz.decide(L('O5', '-18.4', false), st(false)) === 'mark', 'wizard rule: O5 writes the marker and does not open');
  ok(wz.decide(L('O5', '-18.4', false), st(true)) === 'none', 'wizard rule: a marker already there, O5, does nothing');
  ok(wz.decide(L('O1', '-18.4', false), st(true)) === 'none', 'wizard rule: a marker present does not open it');
  ok(wz.decide(null, st(false)) === 'none', 'wizard rule: a failed status read does nothing');
  ok(wz.decide(L('O1', '-18.4', false), { FW: {} }) === 'none', 'wizard rule: no firmware read, no marker support: nothing');

  /* the page level: what wizardSeen does with each */
  reset();
  await wz.wizardSeen(L('O1', '-18.4', true));
  ok(!wz.isOpen() && !posts('/api/switch').length, 'fibre down: the wizard stays shut and nothing is written');
  await wz.wizardSeen(L('O5', '-18.4', false));
  ok(!wz.isOpen() && posts('/api/switch').length === 1 && sw['confd.setup'] === true,
     'O5: the marker is written silently and the wizard stays shut');
  await wz.wizardSeen(L('O1', '-18.4', false));
  ok(!wz.isOpen(), 'a marker present: the wizard does not open');
  reset();
  await wz.wizardSeen(L('O1', '-18.4', false));
  ok(wz.isOpen() && W.auto && !posts('/api/switch').length, 'no marker, light, not O5: the wizard opens and writes nothing yet');
  ok(title() === 'Admin access' && !byId('wiz-pw-pass'), 'the wizard starts at the access step, with no password field when the password is not the default');
  await wz.exitWizard();
  reset({ defaultauth: true });
  await wz.wizardSeen(L('O1', '-18.4', false));
  wz.openWizard(false);
  ok(!wz.isOpen() && !W.autoTried, 'no password set yet: the wizard stays shut, also from Setup, and opens after the save');
  reset({ defaultauth: true, authsaved: true });
  await wz.wizardSeen(L('O1', '-18.4', false));
  ok(title() === 'Admin access' && !byId('wiz-pw-pass') && !byId('wiz-sshkey') && /adds no SSH key/.test(body()),
     'a safe-mode boot after the save: the access step asks for no password and offers no key');
  await wz.exitWizard();
  reset();
  S.SETTINGS = {};
  await wz.wizardSeen(L('O1', '-18.4', false));
  ok(!wz.isOpen(), 'an image that does not say what its keys cost never gets the wizard');

  /* every way out writes the marker, from every step */
  let esc = false;
  for (const [name, exit] of [
    ['Skip', () => click('#wizard-skip')],
    ['the close button', () => click('#wizard-x')],
    ['Escape', () => wz.onCancel({ preventDefault() { esc = true; } })],
  ]) {
    for (const step of ['isp', 'vlan', 'review']) {
      reset();
      esc = false;
      await wz.wizardSeen(L('O1', '-18.4', false));
      while (title() !== { isp: 'Your ISP login', vlan: 'VLAN', review: 'Review and apply' }[step]) await wz.next();
      await exit();
      await tick();
      ok(!wz.isOpen() && sw['confd.setup'] === true && posts('/api/switch').length === 1 && (name !== 'Escape' || esc),
         `${name} on the ${step} step writes the marker and closes`);
    }
  }
  /* the Skip button exists on every step and has the documented label */
  reset();
  wz.openWizard(true);
  const seen = [];
  for (let i = 0; i < 4; i++) {
    seen.push(String(doc.querySelector('#wizard-skip').hidden));
    if (i < 3) await wz.next();
  }
  ok(seen.length === 4 && seen.every((x) => x === 'false')
     && /<button id="wizard-skip"(?![^>]*hidden)[^>]*>Skip, I'll do it later<\/button>/.test(html),
     "Skip, I'll do it later is there, and visible, on every step");
  await wz.exitWizard();
  /* a page unload mid-wizard is the one exit that leaves the marker unset: nothing is written on open or on a step */
  reset();
  wz.openWizard(true);
  ok(posts('/api/switch').length === 0 && !wz.markerOn(), 'opening and walking the wizard writes no marker by itself');
  await wz.exitWizard();

  /* validation, as docs/SETTINGS.md and the daemon have it */
  const pl = wz.ploamParse;
  ok(pl('').empty === true, 'PLOAM: empty means unchanged');
  ok(pl('abc').hex === '61626300000000000000', 'PLOAM: 1 to 10 characters are the text, zero-padded');
  ok(pl('1234567890').hex === '31323334353637383930', 'PLOAM: ten characters are text');
  ok(pl('deadbeef').hex === '64656164626565660000', 'PLOAM: text that is all hex digits is still text');
  ok(pl('31323334353637383930').hex === '31323334353637383930', 'PLOAM: exactly 20 hex digits are the ten bytes');
  ok(pl('ABCDEF0123456789ABCD').hex === 'abcdef0123456789abcd', 'PLOAM: 20 hex digits in capitals');
  ok(pl('0x1234').hex === '12340000000000000000', 'PLOAM: 0x and hex digits are bytes, zero-padded');
  ok(pl('0x' + '12'.repeat(10)).hex === '12'.repeat(10), 'PLOAM: 0x and 20 digits');
  ok(pl('0x123').hex === '3078313233' + '0'.repeat(10), 'PLOAM: 0x with an odd count is five characters of text');
  ok(pl('0x12345678').hex === '12345678' + '0'.repeat(12), 'PLOAM: 0x and 8 digits is hex even though it is 10 characters');
  ok(pl('12345678901').error && pl('1'.repeat(19) + 'x').error, 'PLOAM: 11 to 19 characters are refused');
  ok(pl('z'.repeat(20)).error, 'PLOAM: 20 characters that are not hex are refused');
  ok(pl('0x' + '1'.repeat(22)).error, 'PLOAM: more than 20 hex digits are refused');
  ok(pl('café').error, 'PLOAM: not printable ASCII is refused');
  ok(!/secretsecretsecret/.test(pl('secretsecretsecret').error), 'PLOAM: the message never repeats the input');
  const bad = (f) => wz.problems({ sn: 'ODI012345678', ploam: '', loid: '', loidpw: '', vlan: 'olt', vid: '', pri: '0', ...f });
  ok(!bad({}).sn, 'serial: four characters and eight hex digits pass');
  ok(bad({ sn: 'ODI01234567' }).sn && bad({ sn: 'ODI0123456789' }).sn && bad({ sn: 'ODI0123456zz' }).sn,
     'serial: eleven, thirteen characters and non-hex digits are refused');
  ok(bad({ sn: '' }).sn, 'serial: empty is refused');
  ok(!('vid' in bad({ vlan: 'router' })) && !('vid' in bad({ vlan: 'olt' })), 'VLAN ID is only judged when the stick tags');
  ok(!bad({ vlan: 'stick', vid: '1' }).vid && !bad({ vlan: 'stick', vid: '4094' }).vid, 'VID: 1 and 4094 pass');
  ok(bad({ vlan: 'stick', vid: '0' }).vid && bad({ vlan: 'stick', vid: '4095' }).vid && bad({ vlan: 'stick', vid: '' }).vid
     && bad({ vlan: 'stick', vid: '01' }).vid && bad({ vlan: 'stick', vid: '1x' }).vid,
     'VID: 0, 4095, empty, a leading zero and letters are refused');
  ok(!bad({ vlan: 'stick', vid: '5', pri: '0' }).pri && !bad({ vlan: 'stick', vid: '5', pri: '7' }).pri, 'PRI: 0 and 7 pass');
  ok(bad({ vlan: 'stick', vid: '5', pri: '8' }).pri && bad({ vlan: 'stick', vid: '5', pri: '' }).pri
     && bad({ vlan: 'stick', vid: '5', pri: '-1' }).pri, 'PRI: 8, empty and negative are refused');
  ok(bad({ loid: 'x'.repeat(25) }).loid && bad({ loidpw: 'x'.repeat(13) }).loidpw && bad({ loid: 'a"b' }).loid,
     'LOID: longer than the field, or a quote, is refused');

  /* the choice -> key mapping, only the keys that differ */
  const keys = (f, V) => JSON.stringify(Object.fromEntries(wz.vlanKeys({ vid: '110', pri: '3', ...f }, V)));
  ok(keys({ vlan: 'router' }, { VLAN_CFG_TYPE: '0' }) === '{"VLAN_CFG_TYPE":"1","VLAN_MANU_MODE":"0"}',
     'VLAN: "my router tags" is VLAN_CFG_TYPE 1 with VLAN_MANU_MODE 0 (transparent)');
  ok(keys({ vlan: 'stick', vid: '35', pri: '5' }, { VLAN_CFG_TYPE: '0' })
     === '{"VLAN_CFG_TYPE":"1","VLAN_MANU_MODE":"1","VLAN_MANU_TAG_VID":"35","VLAN_MANU_TAG_PRI":"5"}',
     'VLAN: "the stick tags" is type 1, mode 1, the VID and the priority');
  ok(keys({ vlan: 'olt' }, { VLAN_CFG_TYPE: '1', VLAN_MANU_MODE: '1' }) === '{"VLAN_CFG_TYPE":"0"}',
     'VLAN: "let the OLT decide" is VLAN_CFG_TYPE 0 and touches nothing else');
  ok(keys({ vlan: 'olt' }, { VLAN_CFG_TYPE: '01' }) === '{"VLAN_CFG_TYPE":"0"}', 'VLAN: a config mode 01, which the firmware reads as 1, is set back too');
  ok(keys({ vlan: 'olt' }, { VLAN_CFG_TYPE: '2' }) === '{}' && keys({ vlan: 'olt' }, {}) === '{}',
     'VLAN: the OLT rule already in force (any type but 1) writes nothing');
  ok(keys({ vlan: 'stick', vid: '110', pri: '3' }, HELD) === '{}', 'VLAN: the same tag as stored writes nothing');
  ok(keys({ vlan: 'stick', vid: '110', pri: '0' }, { ...HELD, VLAN_MANU_TAG_PRI: '255' }) === '{}',
     'VLAN: the factory priority 255 is read as 0, as the image does');
  ok(keys({ vlan: 'router' }, { ...HELD, VLAN_MANU_MODE: '0' }) === '{}', 'VLAN: already transparent writes nothing');
  ok(wz.choiceOf({ VLAN_CFG_TYPE: '1', VLAN_MANU_MODE: '0' }) === 'router' && wz.choiceOf({ VLAN_CFG_TYPE: '1', VLAN_MANU_MODE: '1' }) === 'stick'
     && wz.choiceOf({ VLAN_CFG_TYPE: '0' }) === 'olt' && wz.choiceOf({}) === 'olt' && wz.choiceOf({ VLAN_CFG_TYPE: '7', VLAN_MANU_MODE: '1' }) === 'olt',
     'VLAN: the stored keys read back as the question the wizard asks');
  const TWO = { ...HELD, VLAN_CFG_TYPE: '1', VLAN_MANU_OUTER_VID: '4001' };
  ok(wz.choiceOf(TWO) === 'keep' && keys({ vlan: 'keep' }, TWO) === '{}', 'VLAN: two VLANs stored are kept, and nothing is written');
  ok(keys({ vlan: 'router' }, { VLAN_CFG_TYPE: '0', VLAN_MANU_OUTER_VID: '4001' }).includes('"VLAN_MANU_OUTER_VID":""'),
     'VLAN: an outer VLAN left stored under the rules of the OLT does not come back with a manual choice');
  ok(['router', 'stick'].every((vlan) => keys({ vlan }, { VLAN_CFG_TYPE: '0', SVLAN_TPID_8100: '1' }).includes('"SVLAN_TPID_8100":"0"'))
     && keys({ vlan: 'olt' }, { VLAN_CFG_TYPE: '1', SVLAN_TPID_8100: '1' }) === '{"VLAN_CFG_TYPE":"0"}',
     'VLAN: a manual choice turns off the TPID for two tags, the rules of the OLT keep it');

  /* pre-filled from the stick, untouched secrets are not rewritten */
  reset();
  const f0 = wz.initForm();
  ok(f0.sn === 'ODIX00000001' && f0.loid === 'oldloid' && f0.vlan === 'stick' && f0.vid === '110' && f0.pri === '3',
     'the form is pre-filled with the stick values');
  ok(f0.ploam === '' && f0.loidpw === '', 'secrets are never pre-filled');
  ok(wz.planChanges(f0).pairs.length === 0, 'an untouched form writes nothing, secrets included');
  {
    delete S.VALUES.VLAN_MANU_TAG_PRI;
    const why = () => wz.planChanges(wz.initForm()).rows.map((r) => r.note).join('');
    ok(/only with a priority set/.test(why()), 'review: a stick with no priority stored says why one is written');
    wz.openWizard(true);
    await wz.next(); await wz.next(); await wz.next();
    ok(/VLAN_MANU_TAG_PRI.*not set.*only with a priority set/.test(body()), 'review: and it is on screen beside the change');
    await wz.exitWizard();
    reset();
    ok(wz.planChanges({ ...wz.initForm(), pri: '5' }).rows.every((r) => !r.note), 'review: a stored priority that changes has no such note');
  }
  const one = wz.planChanges({ ...f0, sn: 'ODIX00000002' }).pairs;
  ok(one.length === 1 && one[0][0] === 'GPON_SN', 'only the changed key is written');
  const pw = wz.planChanges({ ...f0, ploam: 'abc', loidpw: 'newpw' });
  ok(pw.pairs.map(([k]) => k).join() === 'GPON_PLOAM_PASSWD,LOID_PASSWD,LOID_PASSWD_OLD',
     'a changed PLOAM and LOID password write theirs, with the OLD pair');
  ok(wz.planChanges({ ...f0, ploam: '1234567890' }).pairs.length === 0, 'the PLOAM password already stored, typed again, is no change');
  ok(wz.writeBody(pw.pairs).includes('_confirm=identity'), 'an identity key carries the confirmation');
  ok(!wz.writeBody([['VLAN_MANU_TAG_VID', '5']]).includes('_confirm'), 'a VLAN-only write does not');

  /* review masking: typed secrets never reach the page text */
  reset();
  wz.openWizard(true);
  await wz.next();
  type('wiz-sn', '4F44 4958 0000 0009');
  ok(wz.W.f.sn === 'ODIX00000009' && byId('wiz-sn').value === 'ODIX00000009' && !wz.problems(wz.W.f).sn,
     'wizard: a serial typed as 16 hex digits is converted in the field');
  type('wiz-sn', 'ODIX00000009');
  type('wiz-ploam', 'hunter2pw');
  type('wiz-loid', 'newloid');
  type('wiz-loidpw', 'loidsecret');
  await wz.next(); await wz.next();
  ok(title() === 'Review and apply', 'the wizard reaches the review');
  const rv = body();
  ok(rv.includes('ODIX00000001') && rv.includes('ODIX00000009') && rv.includes('newloid'), 'review: old and new serial and LOID in the clear');
  ok(!/hunter2pw|loidsecret|oldpw|31323334/.test(rv) && rv.includes('•••'), 'review: secrets are dots, old and new, and not in the text');
  ok(/internet drops/.test(rv), 'review: the internet-drop warning is there for identity keys');
  ok(rv.includes('LOID_OLD') && rv.includes('LOID_PASSWD_OLD'), 'review: the paired OLD keys are listed');
  await wz.exitWizard();

  /* apply from the wizard writes exactly the expected keys */
  reset();
  wz.openWizard(true);
  await wz.next();
  type('wiz-sn', 'ODIX00000009');
  type('wiz-ploam', 'abc');
  await wz.next(); await wz.next();
  ok(title() === 'Review and apply', 'apply: at the review');
  await click('#wizard-next');
  const cfg = posts('/api/config');
  ok(cfg.length === 1 && cfg[0].body === 'GPON_SN=ODIX00000009&GPON_PLOAM_PASSWD=61626300000000000000&_confirm=identity',
     'apply: exactly the changed keys, the PLOAM password as the converted hex, and the identity confirmation: ' + (cfg[0] || {}).body);
  ok(posts('/api/apply').length === 1 && posts('/api/apply')[0].body === 'what=omci',
     'apply: omci is applied after the write, in full for identity keys: ' + (posts('/api/apply')[0] || {}).body);
  ok(sw['confd.setup'] === true, 'apply: completing writes the marker');
  ok(W.phase === 'live' && title() === 'Registering with the OLT', 'apply: the live view follows');
  ok(!/secret-looking/.test(body()), 'apply: the script output is not shown');
  await tick();
  ok(/stick is connected/.test(body()), 'live: O5 is reported');
  await click('#wizard-next');
  ok(!wz.isOpen(), 'live: Finish closes the wizard');

  /* From the rules of the OLT to router tags: warned at once, and with the
     VLAN once the installed rules were read. */
  reset();
  S.VALUES = { ...HELD, VLAN_CFG_TYPE: '0' };
  const toRouter = async (services) => {
    SERVICES = services;
    wz.openWizard(true);
    await wz.next(); await wz.next();
    W.f.vlan = 'router';
    await wz.next();
    const first = body();
    for (let i = 0; i < 5; i++) await tick();
    const then = body();
    const shown = all(doc.querySelector('#wizard-body'), (n) => n.className === 'callout warn' && !n.hidden).length;
    await wz.exitWizard();
    SERVICES = '';
    return [first, then, shown];
  };
  const R = 'service id=1 state=live dir=1 kind=forward outer_action=pass inner_action=push wan_outer=none wan_inner=none pon_outer=none pon_inner=100\n';
  const END = 'summary live=1 pending=0 dry_run=0 rebuild_pending=0\n';
  let [r1, r2, shown] = await toRouter(R + END);
  ok(/VLAN rules of the OLT stop/.test(r1) && /put VLAN 100 on the fibre/.test(r2) && shown === 1,
     'review: router tags after the rules of the OLT names the VLAN of the fibre');
  [r1, r2, shown] = await toRouter(R.replace('push', 'pass').replace('pon_inner=100', 'pon_inner=none') + END);
  ok(!/VLAN rules of the OLT stop/.test(r2) && shown === 0, 'review: and says nothing when the rules change no tag');

  /* The priority alone, while a VLAN ID saved earlier waits: applied with it. */
  {
    const review = async (runs) => {
      VLAN_RUNS = runs;
      reset();
      wz.openWizard(true);
      await wz.next(); await wz.next();
      type('wiz-pri', '5');
      await wz.next();
      const off = doc.querySelector('#wizard-next').disabled;
      for (let i = 0; i < 9; i++) await tick();
      const text = body();
      const on = !doc.querySelector('#wizard-next').disabled;
      await wz.exitWizard();
      VLAN_RUNS = 'vlan mode   1\n';
      return [text, off && on];
    };
    const [waits, held] = await review('vlan mode   1\nnot applied VLAN_MANU_TAG_VID (apply.sh omci)\n');
    ok(/A VLAN change saved earlier is not applied yet.*tags with VLAN 110\./.test(waits) && held,
       'review: a priority alone says that the VLAN ID waiting goes with it, and Apply waits for the answer: ' + waits);
    const [none] = await review('vlan mode   1\n');
    ok(/VLAN_MANU_TAG_PRI/.test(none) && !/saved earlier|waits too/.test(none), 'review: and nothing when none waits');
    const [unsure] = await review('');
    ok(/If a VLAN change waits too/.test(unsure), 'review: and "if" when the stick cannot tell');
  }

  /* a VLAN-only change is applied without the internet-drop warning */
  reset();
  wz.openWizard(true);
  await wz.next(); await wz.next();
  type('wiz-vid', '120');
  await wz.next();
  ok(!/internet drops/.test(body()) && /VLAN 120 instead of 110/.test(body()), 'review: a VLAN change warns about the VLAN, not the internet');
  await click('#wizard-next');
  ok(posts('/api/config')[0].body === 'VLAN_MANU_TAG_VID=120', 'apply: a VLAN-only change writes only the VID');
  ok(posts('/api/apply').length === 1 && posts('/api/apply')[0].body === 'what=omci-live',
     'apply: a VLAN-only change is applied live: ' + (posts('/api/apply')[0] || {}).body);
  ok(W.phase === 'live' && /Applied without a re-registration/.test(body()), 'apply: and the live view says how it was applied');
  ok(title() === 'Line status', 'apply: under a heading that does not say it registers');
  await wz.exitWizard();

  /* A live apply that applies nothing: the wizard says saved, not applied,
     keeps its Apply now in view, and goes live only once that worked. */
  const wizButton = (re) => all(doc.querySelector('#wizard-body'), (n) => n.tagName === 'button' && re.test(textOf(n)))[0];
  const vlanToReview = async () => {
    wz.openWizard(true);
    await wz.next(); await wz.next();
    type('wiz-vid', '120');
    await wz.next();
    await click('#wizard-next');
  };
  const keepConfirm = globalThis.confirm;
  globalThis.confirm = () => true;
  reset();
  APPLY.live = { ok: false, applied: false, deferred: true, output: 'secret-looking output' };
  APPLY.full = { ok: false, applied: false, error: 'omcid did not answer', output: 'secret-looking output' };
  await vlanToReview();
  ok(W.phase === 'pending' && title() === 'Review and apply'
     && doc.querySelector('#wizard-count').textContent === 'Saved, not applied'
     && /identity change saved earlier/.test(body()) && !/Registering|Applied without/.test(body()),
     'deferred: the wizard says saved, not applied, and does not go live');
  ok(doc.querySelector('#wizard-next').textContent === 'Finish' && doc.querySelector('#wizard-back').hidden
     && sw['confd.setup'] === true, 'deferred: Finish, no Back, and the marker is written');
  ok(!/secret-looking/.test(body()), 'deferred: the script output is not shown');
  await wizButton(/Apply now/).onclick();
  ok(posts('/api/apply').length === 2 && posts('/api/apply')[1].body === 'what=omci',
     'deferred: Apply now is the full apply: ' + posts('/api/apply').map((c) => c.body).join(' | '));
  ok(W.phase === 'pending' && /Apply failed: omcid did not answer/.test(body()) && wizButton(/Apply now/)
     && !wizButton(/Apply now/).disabled,
     'deferred: a failed Apply now is shown in the wizard, which stays on saved, not applied, and offers it again');
  await click('#wizard-next');
  ok(!wz.isOpen(), 'deferred: Finish closes the wizard');
  reset();
  APPLY.live = { ok: false, applied: false, unsupported: true, output: 'usage: apply.sh' };
  await vlanToReview();
  ok(W.phase === 'pending' && /cannot apply VLAN keys on their own/.test(body()), 'unsupported: saved, not applied, said why');
  await wizButton(/Apply now/).onclick();
  ok(W.phase === 'live' && title() === 'Registering with the OLT' && /Applied\. The Status tab/.test(body()),
     'unsupported: an Apply now that worked starts the live view, with its result in view');
  await wz.exitWizard();
  /* Its Apply now waits for the marker (and a key or a password): clicked
     before, its result would land while the wizard still says saved, not
     applied. */
  reset();
  APPLY.live = { ok: false, applied: false, deferred: true, output: '' };
  let openGate;
  GATE = new Promise((r) => { openGate = r; });
  wz.openWizard(true);
  await wz.next(); await wz.next();
  type('wiz-vid', '120');
  await wz.next();
  const running = click('#wizard-next');
  for (let i = 0; i < 10 && !wizButton(/Apply now/); i++) await tick();
  ok(W.phase === 'applying' && wizButton(/Apply now/) && wizButton(/Apply now/).disabled === true,
     'deferred: Apply now is shown, but off while the wizard still writes');
  ok(doc.querySelector('#wizard-back').hidden, 'apply: no Back while it runs, or the answer would land on a step that is gone');
  openGate();
  await running;
  ok(W.phase === 'pending' && wizButton(/Apply now/).disabled === false, 'deferred: and on once it says saved, not applied');
  await wz.exitWizard();
  /* A live apply that fails offers itself again; once that works, the live view. */
  reset();
  APPLY.live = { ok: false, applied: false, error: 'omcid did not answer' };
  await vlanToReview();
  ok(W.phase === 'pending' && /Apply failed: omcid did not answer/.test(body()) && wizButton(/Try again/),
     'failed: a live apply that failed offers Try again');
  APPLY.live = null;
  await wizButton(/Try again/).onclick();
  ok(posts('/api/apply').length === 2 && posts('/api/apply')[1].body === 'what=omci-live'
     && W.phase === 'live' && title() === 'Line status',
     'failed: Try again is the live apply, and once it worked the live view follows');
  await wz.exitWizard();
  /* A live apply that re-registered all the same (the one before left the
     ONU off the line): the live view is headed as a registration, from the
     first answer and from a Try again. */
  reset();
  APPLY.live = { ok: true, applied: true, reregistered: true, output: '' };
  await vlanToReview();
  ok(W.phase === 'live' && title() === 'Registering with the OLT' && /the ONU re-registers/.test(body()),
     'reregistered: the live view says the ONU registers: ' + title());
  await wz.exitWizard();
  reset();
  APPLY.live = { ok: false, applied: false, error: 'omcid did not answer' };
  await vlanToReview();
  APPLY.live = { ok: true, applied: true, reregistered: true, output: '' };
  await wizButton(/Try again/).onclick();
  ok(W.phase === 'live' && title() === 'Registering with the OLT',
     'reregistered: and so does a Try again that re-registered: ' + title());
  await wz.exitWizard();
  /* O6 and O7 are outside the ladder: the line left O5, no step is done. */
  for (const [state, steps] of [['O3', '11000'], ['O5', '11110'], ['O6', '00000'], ['O7', '00000']]) {
    reset();
    STATE = state;
    await vlanToReview();
    for (let i = 0; i < 5; i++) await tick();
    const ol = all(doc.querySelector('#wizard-body'), (n) => n.classList && n.classList.contains('ladder'))[0];
    const got = ol.children.map((li) => (li.classList.contains('done') ? 1 : 0)).join('');
    ok(got === steps, `live view: ${state} shows the steps done as ${steps}: ${got}`);
    await wz.exitWizard();
  }
  STATE = 'O5';
  /* Still running at the limit of apply.sh: not "Applied", and not "not applied". */
  reset();
  APPLY.live = { ok: true, applied: true, output: 'apply: vlan: still working after 20 s (running); omcid carries on' };
  await vlanToReview();
  ok(W.phase === 'pending' && doc.querySelector('#wizard-count').textContent === 'Not finished yet' && wizButton(/Try again/),
     'wizard: a live apply still running: ' + doc.querySelector('#wizard-count').textContent);
  await wz.exitWizard();
  /* A confd older than the page refuses omci-live: the wizard offers the full apply. */
  reset();
  APPLY.live = { ok: false, error: 'what must be network, omci, syslog, ntp, igmp or sfp', status: 400 };
  await vlanToReview();
  ok(W.phase === 'pending' && /cannot apply VLAN keys on their own/.test(body()) && wizButton(/Apply now/)
     && posts('/api/apply').length === 1, 'old confd: omci-live refused, nothing else applied, Apply now offered');
  await wz.exitWizard();
  globalThis.confirm = keepConfirm;

  /* Written, but the values cannot be read back: applied all the same, and
     the refusal is not taken for the values. */
  for (const [what, fail] of [['no answer', () => { throw new TypeError('Failed to fetch'); }],
    ['an error', () => ({ ok: false, status: 500, json: async () => ({ error: 'busy' }) })]]) {
    reset();
    const stub = globalThis.fetch;
    globalThis.fetch = async (path, init) => (String(path).startsWith('/api/values') ? fail() : stub(path, init));
    await vlanToReview();
    globalThis.fetch = stub;
    ok(W.phase === 'live' && posts('/api/apply').length === 1 && /could not be read back/.test(body()) && S.VALUES.GPON_SN === HELD.GPON_SN,
       `read-back: the setup applies what it wrote when the values give ${what}: ${W.phase}`);
    await wz.exitWizard();
  }

  /* Closed with something stored and not applied: the save bar takes it over,
     since nothing else on the page would bring its apply back. */
  {
    const bar = doc.querySelector('#saveout');
    globalThis.confirm = () => true;
    const late = () => bar.children.filter((n) => n.tagName === 'button');
    const kept = (cls) => late().length === 1 && textOf(late()[0]) === 'Apply now ' + cls && /Saved earlier and not applied/.test(bar.textContent)
      && doc.querySelector('#saveout-wrap').hidden === false;
    const start = () => { reset(); bar.textContent = ''; };
    for (const [how, leave] of [['Finish', () => click('#wizard-next')], ['Skip', () => click('#wizard-skip')], ['Escape', () => wz.onCancel()]]) {
      start();
      APPLY.live = { ok: false, applied: false, deferred: true, output: '' };
      await vlanToReview();
      ok(late().length === 0, 'closing: nothing in the save bar while the setup shows it');
      await leave();
      for (let i = 0; i < 5; i++) await tick();
      ok(!wz.isOpen() && kept('Interrupts internet'), `closing: ${how} on Saved, not applied leaves its Apply now in the save bar: ${textOf(bar)}`);
    }
    await late()[0].onclick();
    ok(posts('/api/apply').at(-1).body === 'what=omci' && late().length === 0 && /Applied/.test(textOf(bar)), 'closing: which applies it, and goes');
    start();
    APPLY.live = { ok: false, applied: false, error: 'busy' };
    await vlanToReview();
    await wz.exitWizard();
    ok(kept('Live'), 'closing: a failed live apply is offered as live: ' + textOf(bar));
    /* Closed while it still ran: the answer decides. */
    for (const [what, live, n] of [['failed', { ok: false, applied: false, error: 'busy' }, 1], ['worked', null, 0]]) {
      start();
      APPLY.live = live;
      let release;
      const stub = globalThis.fetch;
      globalThis.fetch = async (path, init) => {
        if (path === '/api/config') await new Promise((r) => { release = r; });
        return stub(path, init);
      };
      wz.openWizard(true);
      await wz.next(); await wz.next();
      type('wiz-vid', '120');
      await wz.next();
      const busy = click('#wizard-next');
      for (let i = 0; i < 5; i++) await tick();
      await wz.exitWizard();
      release();
      await busy;
      globalThis.fetch = stub;
      ok(!wz.isOpen() && late().length === n, `closing: while the write runs, and the apply ${what}: ${late().length} in the save bar`);
    }
    /* Closed while the Apply now it offered still ran: not offered a second time meanwhile, and the answer decides. */
    for (const [what, full, n] of [['failed', { ok: false, applied: false, error: 'busy' }, 1], ['worked', null, 0]]) {
      start();
      APPLY.live = { ok: false, applied: false, deferred: true, output: '' };
      APPLY.full = full;
      await vlanToReview();
      const stub = globalThis.fetch;
      let release;
      globalThis.fetch = async (path, init) => {
        if (path === '/api/apply') await new Promise((r) => { release = r; });
        return stub(path, init);
      };
      const busy = wizButton(/Apply now/).onclick();
      for (let i = 0; i < 5; i++) await tick();
      await wz.exitWizard();
      ok(!wz.isOpen() && late().length === 0, `closing: nothing in the save bar while the Apply now of the setup runs: ${late().length}`);
      release();
      await busy;
      globalThis.fetch = stub;
      ok(late().length === n && (!n || kept('Interrupts internet')), `closing: and once it ${what}: ${late().length} in the save bar`);
    }
    /* Closed and opened again before the write was answered: still handed over at the next close. */
    start();
    {
      const stub = globalThis.fetch;
      let release;
      globalThis.fetch = async (path, init) => {
        if (path === '/api/config') {
          return { ok: true, status: 200, json: async () => ({ results: [{ name: 'GPON_SN', ok: true, value: 'ODIX00000002' }, { name: 'VLAN_MANU_TAG_VID', ok: false, error: 'no' }],
            needs: ['omci'], interrupts: true }) };
        }
        if (path === '/api/values') await new Promise((r) => { release = r; });
        return stub(path, init);
      };
      const busy = vlanToReview();
      for (let i = 0; i < 9 && !release; i++) await tick();
      await wz.exitWizard();
      wz.openWizard(false);
      release();
      await busy;
      globalThis.fetch = stub;
      await wz.exitWizard();
      ok(kept('Interrupts internet'), 'closing: opened again while the first write still ran: its Apply now is not lost: ' + textOf(bar));
    }
    /* One key stored, the other refused: nothing was applied. */
    start();
    {
      const stub = globalThis.fetch;
      globalThis.fetch = async (path, init) => (path !== '/api/config' ? stub(path, init)
        : { ok: true, status: 200, json: async () => ({ results: [{ name: 'GPON_SN', ok: true, value: 'ODIX00000002' }, { name: 'VLAN_MANU_TAG_VID', ok: false, error: 'no' }],
          needs: ['omci'], interrupts: true }) });
      await vlanToReview();
      ok(W.phase === 'edit' && /nothing was applied/.test(body()), 'closing: a refused key keeps the setup open');
      await wz.exitWizard();
      globalThis.fetch = stub;
      ok(kept('Interrupts internet') && !posts('/api/apply').length, 'closing: the one that was stored is offered in the save bar: ' + textOf(bar));
    }
    start();
    await vlanToReview();
    await wz.exitWizard();
    ok(W.phase === 'live' && late().length === 0, 'closing: nothing after an apply that worked');
    bar.textContent = '';
    globalThis.confirm = keepConfirm;
  }

  /* nothing to write: Finish just writes the marker */
  reset();
  wz.openWizard(false);
  await wz.next(); await wz.next(); await wz.next();
  ok(/nothing to write/.test(body()) && doc.querySelector('#wizard-next').textContent === 'Finish', 'review: nothing changed says so');
  await click('#wizard-next');
  ok(!posts('/api/config').length && sw['confd.setup'] === true && !wz.isOpen(),
     'a legacy stick can review and leave: nothing written but the marker');

  /* the gate, as a pure decision: the page is the password form until a save */
  const { pwGate } = await import(join(root, 'web', 'state.js'));
  ok(pwGate({ defaultauth: true }) && !pwGate({ defaultauth: true, authsaved: true }) && !pwGate({ defaultauth: false })
     && !pwGate({}) && !pwGate(null),
     'gate: only the default with nothing saved yet; a save opens it, a safe-mode boot included');
  {
    const css = readFileSync(join(root, 'web', 'style.css'), 'utf8');
    ok(/id="pw-block"/.test(html) && /id="pw-gate" class="callout warn" hidden/.test(html)
       && /body\.pwgate \.tabs, body\.pwgate \.subtabs, body\.pwgate #s-access > \.block:not\(#pw-block\)/.test(css),
       'gate: the page hides every tab and every other block of System, Access');
    ok(!/id="defaultauth"/.test(html) && !/id="authchip"/.test(html),
       'gate: no second warning about the default password beside it');
    ok(/id="reset-locked"/.test(html) && /id="backup-plain-help"/.test(html)
       && /gives no backup/.test(html.replace(/\s+/g, ' ')),
       'locked past the gate: the reset says why it is off, the plain-file line goes, the safe-mode help names the backup');
  }
  /* a key the daemon refuses stops it too */
  reset();
  DEFAULT = true;   /* the page thought otherwise (a safe-mode boot); the daemon decides */
  wz.openWizard(true);
  await tick();
  type('wiz-sshkey', KEY2);
  await wz.next(); await wz.next(); await wz.next();
  await click('#wizard-next');
  ok(posts('/api/sshkeys').length === 1 && !INSTALLED.includes(KEY2) && !posts('/api/config').length
     && sw['confd.setup'] !== true && W.phase === 'edit' && /SSH key: refused/.test(body()),
     'key refused: no config write, no marker, the refusal shown');

  /* the VLAN step draws each answer as Config > VLAN does */
  {
    reset();
    wz.openWizard(true);
    await tick();
    await wz.next(); await wz.next();
    const drawn = () => all(doc.querySelector('#wizard-body'), (n) => n.className === 'wiz-draw').map(textOf);
    const d = drawn();
    ok(d.length === 3 && /On the fibre.*At the router/.test(d[0]) && /set by the OLT/.test(d[0]) && /router tag/.test(d[1]),
       'wizard VLAN: one drawing for each answer');
    ok(/On the fibreVLAN 110At the routeruntagged/.test(d[2]), 'wizard VLAN: the stick tags it, with the stored VLAN: ' + d[2]);
    const group = all(doc.querySelector('#wizard-body'), (n) => n.className === 'wiz-choices')[0].children;
    const at = group.findIndex((n) => n.className === 'wiz-stick');
    ok(at === group.length - 1 && /The stick adds the VLAN/.test(textOf(group[at - 1])),
       'wizard VLAN: the VLAN ID field sits under its own choice');
    type('wiz-vid', '35');
    ok(/On the fibreVLAN 35At the routeruntagged/.test(drawn()[2]) && drawn()[0] === d[0], 'wizard VLAN: the drawing follows the VLAN typed');
    await wz.exitWizard();
    reset();
    S.VALUES = { ...HELD, VLAN_MANU_OUTER_VID: '20', SVLAN_TPID_8100: '1' };
    wz.openWizard(true);
    await tick();
    await wz.next(); await wz.next();
    ok(drawn().length === 4 && /VLAN 20/.test(drawn()[0]) && /VLAN 110/.test(drawn()[0]), 'wizard VLAN: two stored tags are drawn as stored: ' + drawn()[0]);
    await wz.exitWizard();
  }
  /* the router line of the last step: as Status, once the MIB stays the same */
  {
    const keepTimers = [globalThis.setInterval, globalThis.clearInterval];
    let tickFn = null, cleared = false;
    globalThis.setInterval = (f) => { tickFn = f; cleared = false; return 7; };
    globalThis.clearInterval = (id) => { if (id === 7) cleared = true; };
    const ROW = (dir) => `service id=${dir} state=live kind=forward dir=${dir} rule_gen=5 us_gem=700 ds_gem=700 tcont_me=32769 outer_action=pass `
      + 'inner_action=push wan_outer=none wan_inner=none pon_outer=none pon_inner=1001';
    const sum = (p) => `summary live=2 pending=0 dry_run=0 rebuild_pending=${p} refused=0\n`;
    const READY = ROW(1) + '\n' + ROW(2) + '\n' + sum(0);
    const one = () => all(doc.querySelector('#wizard-body'), (n) => n.className === 'wiz-router')[0];
    const settle = () => new Promise((r) => setTimeout(r, 5));
    const run = async () => { calls = []; await tickFn(); await settle(); };
    GEMS = ['=================================', 'GemPortCtp', '=================================', 'EntityID: 0x0001',
      '=================================', ''].join('\n');
    reset();
    SERVICES = READY;
    wz.openWizard(true);
    await tick();
    type('wiz-sshkey', KEY2);
    await wz.next(); await wz.next(); await wz.next();
    await click('#wizard-next');
    await settle();
    ok(W.phase === 'live' && one().hidden && !cleared, 'wizard router line: not said from the first look, and it goes on asking');
    MIB_SYNC = 6;
    await run();
    await run();
    ok(one().hidden && !cleared, 'wizard router line: a MIB that changed starts the wait over');
    await run();
    ok(!one().hidden && textOf(one()) === 'On your router: set no VLAN, the stick adds the tag.' && cleared,
       'wizard router line: said once the MIB stays, as Status says it, and then it stops asking: ' + textOf(one()));
    await wz.exitWizard();
    reset();
    SERVICES = ROW(1) + '\n' + sum(0);
    wz.openWizard(true);
    await tick();
    type('wiz-sshkey', KEY2);
    await wz.next(); await wz.next(); await wz.next();
    await click('#wizard-next');
    await settle();
    await run(); await run();
    ok(one().hidden && cleared, 'wizard router line: absent when the rules do not settle it');
    await wz.exitWizard();
    reset();
    SERVICES = READY.replace(sum(0), sum(1));
    wz.openWizard(true);
    await tick();
    type('wiz-sshkey', KEY2);
    await wz.next(); await wz.next(); await wz.next();
    await click('#wizard-next');
    await settle();
    await run(); await run();
    ok(one().hidden && !cleared, 'wizard router line: rules being rebuilt are waited for');
    const answering = globalThis.fetch;
    globalThis.fetch = async (path, init) => {
      if (/cmd=state/.test(path)) throw new TypeError('no answer');
      return answering(path, init);
    };
    await run();
    ok(/The line is up\./.test(body()), 'wizard router line: a failed read of it leaves the rest of the view');
    globalThis.fetch = answering;
    /* From here on the rules are ready, so only what is tested holds the line back. */
    SERVICES = READY;
    for (const verb of ['state', 'services']) {
      globalThis.fetch = async (path, init) => (String(path).endsWith('cmd=' + verb)
        ? { ok: true, status: 200, json: async () => ({ ok: false, raw: '', error: 'omcicli timed out' }) } : answering(path, init));
      await run(); await run(); await run();
      ok(one().hidden && !cleared, `wizard router line: a run of ${verb} that failed is asked again`);
    }
    globalThis.fetch = answering;
    RESETS = 'mib resets : olt 9 local 0 olt in last 600 s 9 loop yes\n';
    await run(); await run(); await run(); await run();
    ok(one().hidden && !cleared, 'wizard router line: not said in a MIB reset loop');
    RESETS = '';
    STATE = 'O2';
    SERVICES = READY;
    await run();
    STATE = 'O5';
    await run();
    ok(one().hidden, 'wizard router line: a drop out of O5 starts the wait over');
    await wz.exitWizard();
    [globalThis.setInterval, globalThis.clearInterval] = keepTimers;
    SERVICES = '';
    GEMS = '';
  }
  /* the SSH key: shown against what is installed, checked like System, Access, added through /api/sshkeys */
  reset();
  INSTALLED = [KEY];
  wz.openWizard(true);
  await tick();
  ok(/1 key installed: ssh-ed25519 laptop/.test(textOf(doc.querySelector('#wizard-body'))) && !body().includes('AAAAC3'),
     'ssh key: the installed keys are shown as a count and comments, never the key');
  ok(/no ssh password/.test(body()), 'ssh key: the step says ssh uses keys only');
  type('wiz-sshkey', 'hello world');
  ok(doc.querySelector('#wizard-next').disabled === true && byId('wiz-sshkey-msg').textContent !== '', 'ssh key: a line that is not a key blocks Next');
  type('wiz-sshkey', KEY);
  ok(doc.querySelector('#wizard-next').disabled === true && /already in the list/.test(byId('wiz-sshkey-msg').textContent),
     'ssh key: a key already installed is refused before it is sent');
  type('wiz-sshkey', KEY2);
  ok(doc.querySelector('#wizard-next').disabled === false && byId('wiz-sshkey-msg').textContent === '', 'ssh key: a good new key passes');
  await wz.next(); await wz.next(); await wz.next();
  ok(/SSH key/.test(body()) && /add ssh-ed25519 desk/.test(body()) && !body().includes('AAAAC3') && !/AAAAIKkK/.test(body()),
     'ssh key: the review says "add <type> <comment>" and never shows the key');
  await click('#wizard-next');
  const sk = posts('/api/sshkeys');
  ok(sk.length === 1 && new URLSearchParams(sk[0].body).get('key') === KEY2 && !posts('/api/config').length,
     'ssh key: apply appends exactly that key through /api/sshkeys and writes no config key');
  ok(INSTALLED.length === 2 && /SSH key: added/.test(body()), 'ssh key: and says so');
  await wz.exitWizard();
  /* a key with no password step on a default-password stick, and the daemon refusing a duplicate that raced in */
  reset();
  wz.openWizard(true);
  await tick();
  type('wiz-sshkey', KEY);
  INSTALLED = [KEY];
  await wz.next(); await wz.next(); await wz.next();
  await click('#wizard-next');
  ok(/SSH key: that key is already in the file/.test(body()), 'ssh key: a duplicate the daemon refuses is reported, not hidden');
  await wz.exitWizard();
  reset();
  wz.openWizard(true);
  await tick();
  await wz.next(); await wz.next(); await wz.next();
  await click('#wizard-next');
  ok(!posts('/api/sshkeys').length, 'ssh key: skipping it sends nothing');
  /* a key file the daemon refuses to list is not "no keys" */
  await wz.exitWizard();
  reset();
  INSTALLED = null;
  wz.openWizard(true);
  await tick();
  ok(/could not be listed: authorized_keys is larger/.test(body()) && !/No keys installed yet/.test(body()),
     'ssh key: a key file the daemon will not list is reported, not shown as no keys');
  INSTALLED = [];

  /* the hints under the ladder */
  ok(wz.liveHint(L('O5', '-18', false), 0).cls === 'good', 'live hint: O5 is good news');
  ok(/loss of signal/.test(wz.liveHint(L('O1', '-18', true), 0).text), 'live hint: LOS says there is no light on the fibre');
  ok(/wrong serial number or PLOAM/.test(wz.liveHint(L('O3', '-18', false), 20).text),
     'live hint: stuck before O5 with light points at the serial and the PLOAM password');
  ok(!/wrong serial/.test(wz.liveHint(L('O3', '-18', false), 2).text), 'live hint: not yet, early in the registration');
  ok(wz.liveHint(L('O5', '-18', false), 40, { gem: 0, o5Polls: 1 }).cls !== 'bad',
     'live hint: reaching O5 late is not a missing service at once');
  ok(wz.liveHint(L('O5', '-18', false), 40, { gem: 0, o5Polls: 12 }).cls === 'bad',
     'live hint: but no service after the stall in O5 is');

  globalThis.fetch = keepFetch;
  S.VALUES = keepS.V; S.SETTINGS = keepS.SET; S.FW = keepS.FW;
}

/*
 * The update notice. The release list comes from the internet, so what is
 * tested is mostly what it may NOT do: the version rules, the daily limit, the
 * notes rendering inert, and storage failing.
 */
{
  const U = await import(join(root, 'web', 'updates.js'));
  const v = U.parseVersion;
  const lt = (a, b) => U.compareVersions(v(a), v(b)) < 0;
  ok(v('v1.12.0') && v('v1.12.0').minor === 12 && v('v1.13.0-beta.1').pre.join('.') === 'beta.1',
     'updates: release tags parse, with and without a prerelease');
  ok(['hostserdes4', '1.12.0', 'v1.12', 'v1.12.0+x', 'v1.2.3-', 'ODI-260910-6861b53', '', undefined, 'v1.12.0 '].every((t) => v(t) === null),
     'updates: anything else is not a release tag');
  ok(lt('v1.13.0-beta.1', 'v1.13.0') && !lt('v1.13.0', 'v1.13.0-beta.1'),
     'updates: 1.13.0-beta.1 is older than 1.13.0');
  ok(lt('v1.12.9', 'v1.13.0-beta.1') && lt('v1.9.0', 'v1.10.0'), 'updates: numbers compare as numbers');
  ok(lt('v1.13.0-alpha', 'v1.13.0-beta') && lt('v1.13.0-beta.2', 'v1.13.0-beta.11') && lt('v1.13.0-beta', 'v1.13.0-beta.1')
     && lt('v1.13.0-1', 'v1.13.0-a') && lt('v1.13.0-rc.1', 'v1.13.0'), 'updates: prerelease identifiers follow semver precedence');
  ok(U.compareVersions(v('v1.2.3'), v('v1.2.3')) === 0, 'updates: equal versions compare equal');

  const rel = (tag, extra) => ({ tag_name: tag, published_at: '2026-10-20T10:00:00Z',
    html_url: 'https://github.com/AndreZiviani/odi-oss/releases/tag/' + tag, body: 'notes ' + tag, ...extra });
  const LIST = [rel('v1.13.0-beta.1', { prerelease: true }), rel('v1.12.1'), rel('v1.12.0'), rel('v1.11.0'),
    rel('v1.14.0', { draft: true }), rel('not-a-version'), rel('v1.13.0-beta.2', { prerelease: true })];
  const tags = (run) => U.newerReleases(LIST, run).map((r) => r.tag);
  ok(tags('v1.12.0').join() === 'v1.12.1', 'updates: a stable stick is offered stable releases only, drafts and odd tags skipped');
  ok(tags('v1.13.0-beta.1').join() === 'v1.13.0-beta.2', 'updates: a pre-release stick is not offered an older stable one');
  ok(tags('v1.12.1-rc.1').join() === 'v1.13.0-beta.2,v1.13.0-beta.1,v1.12.1',
     'updates: a pre-release stick is offered pre-releases too, newest first');
  ok(tags('v1.12.1').join() === '', 'updates: nothing newer, nothing offered');
  ok(tags('hostserdes4').length === 0 && tags(undefined).length === 0, 'updates: a non-release running version offers nothing');
  ok(U.newerReleases(LIST, 'v1.12.0')[0].url === 'https://github.com/AndreZiviani/odi-oss/releases/tag/v1.12.1',
     'updates: each release carries its tag, date and page link');
  const odd = U.cleanRelease(rel('v1.12.5', { html_url: 'javascript:alert(1)' }));
  ok(odd.url === 'https://github.com/AndreZiviani/odi-oss/releases/tag/v1.12.5', 'updates: a page link that is not on github.com is replaced');
  ok(U.cleanRelease(rel('v1.12.5', { html_url: 'https://evil.example/x' })).url.startsWith('https://github.com/'),
     'updates: a page link on another host is replaced');

  /* The daily check, with storage. */
  const mem = new Map();
  globalThis.localStorage = { getItem: (k) => (mem.has(k) ? mem.get(k) : null), setItem: (k, x) => { mem.set(k, String(x)); } };
  let calls = 0, mode = 'ok';
  const fake = async (url, opt) => {
    calls++;
    if (url !== U.API_URL || opt.credentials !== 'omit' || opt.referrerPolicy !== 'no-referrer') throw new Error('bad request');
    if (mode === 'throw') throw new Error('offline');
    if (mode === '403') return { ok: false, status: 403, json: async () => ({}) };
    if (mode === 'junk') return { ok: true, status: 200, json: async () => ({ message: 'x' }) };
    return { ok: true, status: 200, json: async () => LIST };
  };
  const fw = (running, off) => ({ running, switches: { 'update-check.off': !!off } });
  const T0 = 1760000000000;
  let got = await U.offered(fw('v1.12.0'), T0, fake);
  ok(calls === 1 && got.length === 1 && got[0].tag === 'v1.12.1', 'updates: the first look fetches once and offers the newer release');
  got = await U.offered(fw('v1.12.0'), T0 + 3600 * 1000, fake);
  ok(calls === 1 && got.length === 1, 'updates: within a day the cache answers, no second fetch');
  got = await U.offered(fw('v1.12.1'), T0 + 7200 * 1000, fake);
  ok(calls === 1 && got.length === 0, 'updates: a new running version is judged from the cache, not refetched');
  mode = '403';
  got = await U.offered(fw('v1.12.0'), T0 + U.DAY_MS + 1000, fake);
  ok(calls === 2 && got.length === 1, 'updates: after a day it asks again; a refusal keeps the old list');
  await U.offered(fw('v1.12.0'), T0 + U.DAY_MS + 2000, fake);
  ok(calls === 2, 'updates: a failed attempt is not retried before the next day');
  mem.clear(); mode = 'throw';
  got = await U.offered(fw('v1.12.0'), T0, fake);
  ok(got.length === 0, 'updates: offline is silent and offers nothing');
  mem.clear(); mode = 'junk';
  got = await U.offered(fw('v1.12.0'), T0, fake);
  ok(got.length === 0, 'updates: an answer that is not a list is silent');
  mem.set(U.CACHE_KEY, '{not json');
  mode = 'ok';
  got = await U.offered(fw('v1.12.0'), T0, fake);
  ok(got.length === 1, 'updates: a damaged cache is ignored');
  const before = calls;
  ok((await U.offered(fw('v1.12.0', true), T0 + 9 * U.DAY_MS, fake)).length === 0 && calls === before,
     'updates: switched off on the stick, nothing is fetched or offered');
  ok((await U.offered(fw('hostserdes4'), T0 + 9 * U.DAY_MS, fake)).length === 0 && calls === before,
     'updates: a local build name is skipped without a fetch');

  /* Storage that throws: no crash, and the answer still comes. */
  globalThis.localStorage = { getItem() { throw new Error('denied'); }, setItem() { throw new Error('denied'); } };
  calls = 0;
  got = await U.offered(fw('v1.12.0'), T0, fake);
  ok(got.length === 1 && calls === 1, 'updates: storage that throws still gives the notice');
  delete globalThis.localStorage;
  got = await U.offered(fw('v1.12.0'), T0, fake);
  ok(got.length === 1, 'updates: no storage at all still gives the notice');

  /* What the dialog leaves out. */
  const page = Array.from({ length: 30 }, (_, i) => rel('v1.' + (30 - i) + '.0'));
  mem.clear(); globalThis.localStorage = { getItem: (k) => (mem.has(k) ? mem.get(k) : null), setItem: (k, x) => { mem.set(k, String(x)); } };
  const fakePage = async () => ({ ok: true, status: 200, json: async () => page });
  let lk = await U.lookup(fw('v1.5.0'), T0, fakePage);
  ok(lk.offer.length === 25 && !lk.cut && U.olderLine(lk.offer.length, lk.cut) === '15 older releases not shown',
     'updates: more newer releases than the dialog lists says how many are left out');
  lk = await U.lookup(fw('v1.5.0'), T0 + 1000, fakePage);
  ok(lk.offer.length === 25, 'updates: the cached list gives the same count');
  mem.clear();
  lk = await U.lookup(fw('v1.0.0'), T0, fakePage);
  ok(lk.cut && U.olderLine(lk.offer.length, lk.cut) === 'Older releases not shown',
     'updates: a full page whose oldest is newer than the running version may have cut older ones off');
  mem.clear();
  lk = await U.lookup(fw('v1.12.0'), T0, async () => ({ ok: true, json: async () => page.slice(0, 10) }));
  ok(!lk.cut && U.olderLine(5, false) === '' && U.olderLine(11, false) === '1 older release not shown',
     'updates: a short page, or a running version inside it, leaves nothing out');
  lk = await U.lookup(fw('v1.12.0'), T0 + 1000, fakePage);
  ok(!lk.cut, 'updates: a running version inside a full page leaves nothing out');
  {
    const n = U.olderNode(25, false), a = n.children[0];
    ok(U.olderNode(10, false) === null && a.textContent === '15 older releases not shown' && a.attrs.href === 'https://github.com/AndreZiviani/odi-oss/releases'
       && a.attrs.rel === 'noopener noreferrer' && a.attrs.target === '_blank' && U.olderNode(3, true).children[0].textContent === 'Older releases not shown',
       'updates: the last line is a noopener link to the releases list, and absent when nothing is left out');
  }

  /* Dismissal is per version. */
  const offer = U.newerReleases(LIST, 'v1.12.0');
  ok(U.barShown(offer, null) && !U.barShown(offer, 'v1.12.1') && U.barShown(offer, 'v1.11.0') && !U.barShown([], null),
     'updates: the bar hides for the dismissed version and returns for a newer one');

  /* The notes: markdown from the internet, shown as text. */
  const walk = (n, f) => { f(n); for (const c of n.children || []) walk(c, f); };
  const nodesOf = (body) => { const all = []; walk(U.notesNode(body), (n) => all.push(n)); return all; };
  const hostile = [
    '## Changes', '- fixed **bold** and `code`', '- <script>alert(1)</script>', '',
    '<img src=x onerror="alert(2)">', '[click](javascript:alert(3)) [ok](https://example.com/a?b=1) [d](data:text/html,x)',
    '[cred](https://user:pw@example.com/) [h](http://example.com) <a href=//x.example>y</a>', 'see https://github.com/AndreZiviani/odi-oss/pull/12.',
  ].join('\n');
  const all = nodesOf(hostile);
  const tagsUsed = new Set(all.filter((n) => n.tagName).map((n) => n.tagName));
  ok([...tagsUsed].every((t) => ['div', 'p', 'ul', 'li', 'strong', 'code', 'a'].includes(t)),
     'updates: notes build only div, p, ul, li, strong, code and a elements: ' + [...tagsUsed].join(' '));
  const links = all.filter((n) => n.tagName === 'a');
  ok(links.length === 2 && links[0].attrs.href === 'https://example.com/a?b=1' && links.every((a) => /^https:\/\//.test(a.attrs.href) && a.attrs.rel === 'noopener noreferrer' && a.attrs.target === '_blank'),
     'updates: only https links are made, opened with noopener noreferrer in a new tab');
  ok(links[1].attrs.href === 'https://github.com/AndreZiviani/odi-oss/pull/12' && links[1].textContent === 'https://github.com/AndreZiviani/odi-oss/pull/12',
     'updates: a bare URL becomes a link without its closing full stop');
  const shown = textOf(U.notesNode(hostile));
  ok(shown.includes('<script>alert(1)</script>') && shown.includes('<img src=x onerror="alert(2)">')
     && shown.includes('<a href=//x.example>') && shown.includes('click') && shown.includes('data:') === false,
     'updates: markup in the notes is shown as text, not built');
  ok(all.every((n) => !n.attrs || !Object.keys(n.attrs).some((k) => /^on/i.test(k))), 'updates: no element gets an event handler attribute');
  ok(!/innerHTML|insertAdjacentHTML|outerHTML|document\.write/.test(readFileSync(join(root, 'web', 'updates.js'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')),
     'updates: updates.js never sets HTML from a string');
  const long = U.parseNotes(Array.from({ length: 500 }, (_, i) => '- item ' + i + '\n\npara ' + i).join('\n'));
  const bullets = U.parseNotes(Array.from({ length: 500 }, (_, i) => '- item ' + i).join('\n'));
  ok(long.blocks.length <= 62 && long.more && bullets.blocks[0].items.length <= 60 && bullets.more,
     'updates: a long body, or a very long list, is cut, and says so');
  ok(U.cleanRelease(rel('v1.12.5', { body: 'x'.repeat(100000) })).body.length === 6000, 'updates: the stored notes are capped');
  const h = U.parseNotes('# T\ntext one\ntext two\n* a\n* b\n1. c\n\nlast');
  ok(h.blocks.map((b) => b.t).join() === 'h,p,ul,p' && h.blocks[2].items.length === 3,
     'updates: headings, paragraphs and bullet lists');
}

/* --- is the uploaded file a published one -------------------------------- */
{
  const U = await import(join(root, 'web', 'updates.js'));
  const fwm = await import(join(root, 'web', 'firmware.js'));
  const { S: St } = await import(join(root, 'web', 'state.js'));
  const A = 'a1'.repeat(32), B = 'b2'.repeat(32), OTHER = 'c3'.repeat(32);
  const rel = (tag, sha, extra) => ({ tag_name: tag, prerelease: tag.includes('-'), assets: [
    { name: tag + '-sources.tar', digest: 'sha256:' + OTHER },
    { name: tag + '.tar', ...(sha === undefined ? {} : { digest: sha }) }], ...extra });
  const mem = new Map();
  globalThis.localStorage = { getItem: (k) => (mem.has(k) ? mem.get(k) : null), setItem: (k, x) => { mem.set(k, String(x)); } };
  let list = [rel('v1.24.0', 'sha256:' + A), rel('v1.25.0-beta.1', 'sha256:' + B.toUpperCase())];
  let calls = 0, mode = 'ok';
  const fake = async () => {
    calls++;
    if (mode === 'throw') throw new Error('offline');
    if (mode === '403') return { ok: false, status: 403, json: async () => ({}) };
    return { ok: true, status: 200, json: async () => list };
  };
  const on = { running: 'own-build', switches: { 'update-check.off': false } };
  const T0 = 1760000000000;
  const ask = (sha, fw = on, at = T0) => U.publishedFile(fw, sha, at, fake);
  const says = async (re, sha, what, fw, at) => { const r = await ask(sha, fw, at); ok(!!r && re.test(r.text), what + ': ' + (r && r.text)); return r; };

  ok((await ask(A, { switches: { 'update-check.off': true } })).text
     === 'Not compared with the published releases, as looking for new releases is off.' && calls === 0,
     'published: switched off, GitHub is not asked and the page says why');
  ok(await ask(A, null) === null && await ask('', on) === null && calls === 0,
     'published: without the stick answer or a hash, nothing is said and nothing asked');
  await says(/^This is the published v1\.24\.0 file\.$/, A, 'published: a match names the release');
  await says(/^This is the published v1\.25\.0-beta\.1 file, a pre-release\.$/, B, 'published: a pre-release is named as one');
  ok(calls === 1, 'published: a match in the cached list asks nothing again');
  await says(/matches none of the published releases: it may be your own build, or a changed or damaged download\.$/, OTHER,
    'published: no match, whole list (the sources tarball does not count)');
  ok(calls === 2, 'published: a file not in the cached list makes the list be read again');
  list = [rel('v1.26.0', 'sha256:' + OTHER), ...list];
  await says(/^This is the published v1\.26\.0 file\.$/, OTHER, 'published: a release newer than the cache is found');

  mem.clear(); mode = 'throw';
  await says(/could not be read from GitHub, so the file was not compared\.$/, A, 'published: offline');
  mode = '403';
  await says(/could not be read from GitHub/, A, 'published: rate limited');
  mode = 'ok';
  mem.clear(); list = [];
  await says(/could not be read from GitHub/, A, 'published: an empty list compares nothing');

  mem.clear(); list = [rel('v1.24.0', 'sha256:' + A), rel('v1.23.0', undefined), rel('v1.22.0', 'md5:abc')];
  await says(/^Not compared with every release: GitHub gave no usable checksum for some\.$/, OTHER,
    'published: a missing or malformed digest claims nothing');
  await says(/^This is the published v1\.24\.0 file\.$/, A, 'published: and a match still counts');
  mem.clear(); list = [rel('v1.24.0', 'sha256:' + A), { tag_name: 'v1.0.3', assets: [] }];
  await says(/matches none of the published releases/, OTHER, 'published: a release with no image file is not a gap');

  mem.clear(); list = Array.from({ length: 30 }, (_, i) => rel('v1.' + (30 - i) + '.0', 'sha256:' + A));
  const full = await says(/^This file matches none of the 30 newest releases\. Older ones were not compared: it may be one of them, your own build, or a changed or damaged download\.$/, OTHER,
    'published: a full page does not claim that nothing matches');
  ok(full.cls === 'warn', 'published: a file that matches nothing is marked as a warning');

  /* A list cached before the checksums were kept has none: it is read again. */
  mem.clear(); calls = 0; list = [rel('v1.24.0', 'sha256:' + A)];
  mem.set(U.CACHE_KEY, JSON.stringify({ t: T0, rel: [{ tag: 'v1.24.0', url: '', body: '' }], full: false }));
  await says(/^This is the published v1\.24\.0 file\.$/, A, 'published: an old cache is not trusted to say no');
  ok(calls === 1, 'published: by reading the list once');

  /* Through the upload itself. */
  mem.clear();
  const keepX = globalThis.XMLHttpRequest, keepF = globalThis.fetch, keepFW = St.FW;
  globalThis.XMLHttpRequest = class { constructor() { this.upload = {}; } open() {}
    send() { this.status = 200; this.responseText = JSON.stringify({ ok: true, bytes: 10, sha256: A }); this.onload(); } };
  globalThis.fetch = async (url, o) => (String(url).includes('api.github.com') ? fake(url, o) : keepF(url, o));
  St.FW = { ...API['/api/firmware'], switches: {} };
  const out = doc.createElement('div');
  fwm.sendImage({ name: 'img.tar', size: 10 }, out);
  await new Promise((r) => setTimeout(r, 20));
  ok(textOf(out).includes('This is the published v1.24.0 file.'), 'upload: the page says whether the file is a published one');
  St.FW = { ...API['/api/firmware'], switches: { 'update-check.off': true } };
  const before = calls;
  const off = doc.createElement('div');
  fwm.sendImage({ name: 'img.tar', size: 10 }, off);
  await new Promise((r) => setTimeout(r, 20));
  ok(calls === before && /looking for new releases is off/.test(textOf(off)), 'upload: and with the check off it asks nothing');
  globalThis.XMLHttpRequest = keepX; globalThis.fetch = keepF; St.FW = keepFW;
  delete globalThis.localStorage;

}

/* --- the link to the project --------------------------------------------- */
{
  for (const page of ['index.html', 'login.html']) {
    const html = readFileSync(join(root, 'web', page), 'utf8');
    ok(/<footer class="pagefoot">\s*<a href="https:\/\/github\.com\/AndreZiviani\/odi-oss" target="_blank" rel="noopener noreferrer">odi-oss on GitHub<\/a>/.test(html),
       page + ' footer: a link to the project, in a new tab, with no opener');
  }
}

const githubCalls = [];
{
  const base = globalThis.fetch;
  globalThis.fetch = async (path, ...rest) => {
    if (String(path).includes('api.github.com')) { githubCalls.push(path); throw new Error('no network'); }
    return base(path, ...rest);
  };
}
/* --- the loading card ---------------------------------------------------- */
{
  const html = readFileSync(join(root, 'web', 'index.html'), 'utf8');
  const at = html.indexOf('<div id="loading" role="status">');
  const code = /<script id="loading-watch">([\s\S]*?)<\/script>/.exec(html);
  ok(at > 0 && at < html.indexOf('<header') && code && code.index > at,
     'loading: the card and its watcher come first in the page, before app.js');
  ok(/id="loading-text">Connecting to the stick\u2026</.test(html) && /<button id="loading-retry"[^>]*hidden>Retry</.test(html),
     'loading: says it is connecting, with Retry out of the way at first');

  /* The watcher alone, as when a module fails to load and app.js never runs. */
  const start = () => {
    const ids = {};
    const node = () => ({ dataset: {}, hidden: false, textContent: '' });
    const d = { on: {}, getElementById: (i) => (ids[i] ||= node()),
      addEventListener(t, f, capture) { d.on[t] = { f, capture }; } };
    const onWindow = []; const timers = []; let reloads = 0;
    d.getElementById('loading-retry').hidden = true;
    new Function('document', 'addEventListener', 'setTimeout', 'clearTimeout', 'location', code ? code[1] : '')(
      d, (t) => onWindow.push(t), (f, n) => timers.push({ f, ms: n }), (id) => { if (id) timers[id - 1].f = () => {}; },
      { reload: () => { reloads++; } });
    const fire = (t, tagName, id = tagName === 'SCRIPT' ? 'app-script' : '') => d.on[t]?.f({ target: { tagName, id } });
    const after = (ms) => timers.filter((t) => t.ms === ms).forEach((t) => t.f());
    const on = () => d.getElementById('loading').dataset.on === '1';
    return { ids, d, onWindow, fire, on, waits: timers.map((t) => t.ms).join(), soon: () => after(700),
      slow: () => after(30000), reloads: () => reloads };
  };
  const quiet = (w) => w.ids['loading-retry'].hidden;
  const failedNow = (w) => !quiet(w) && w.ids.loading.dataset.still === '1'
    && /could not be loaded/.test(w.ids['loading-text'].textContent);
  let w = start();
  ok(!w.on() && quiet(w) && w.waits === '700,30000', 'loading: nothing to see at first: ' + w.waits);
  w.soon();
  ok(w.on() && quiet(w), 'loading: the card after 700 ms, with no Retry yet');
  w = start();
  w.slow();
  ok(!quiet(w) && w.ids.loading.dataset.still === '1' && /Still waiting/.test(w.ids['loading-text'].textContent),
     'loading: then says it is still waiting, stops the ring and offers Retry');
  w.ids['loading-retry'].onclick?.();
  ok(w.reloads() === 1, 'loading: Retry reloads the page');
  w = start();
  w.fire('error', 'LINK'); w.fire('load', 'LINK');
  ok(quiet(w), 'loading: a stylesheet or icon is not a module');
  ok(w.onWindow.length === 0 && w.d.on.error?.capture === true && w.d.on.load?.capture === true,
     'loading: a script error on the window is not listened for');
  w.fire('error', 'SCRIPT');
  ok(failedNow(w) && w.on(), 'loading: a module that cannot be fetched says so at once, with Retry');
  w.slow();
  ok(failedNow(w), 'loading: and the slow text does not replace it');
  w = start(); w.fire('load', 'SCRIPT');
  ok(failedNow(w), 'loading: a module that arrives and does not run says so');
  /* A script that is not ours, as an extension of the browser adds, says
     nothing about the page: it can load or fail before app.js has arrived. */
  w = start(); w.fire('load', 'SCRIPT', ''); w.fire('error', 'SCRIPT', '');
  ok(quiet(w), 'loading: another script that loads or fails is not the page failing');
  ok(/<script type="module" src="\/app\.js" id="app-script">/.test(html), 'loading: the watched script is the one of the page');
  w = start(); w.d.getElementById('loading').dataset.app = '1'; w.fire('load', 'SCRIPT');
  ok(quiet(w), 'loading: not one where app.js has started');
  w = start(); w.d.on['odi-loadfail']?.f();
  ok(failedNow(w), 'loading: and app.js reporting a failed read or start');

  const css = readFileSync(join(root, 'web', 'style.css'), 'utf8');
  ok(/#loading \{[^}]*position: fixed/.test(css), 'loading: out of the flow, so nothing moves when it goes');
  ok(/#loading\[data-on\]:not\(\[hidden\]\) ~ main \{ opacity: 0\.35; \}/.test(css)
     && /#loading:not\(\[data-on\]\) \{ visibility: hidden; \}/.test(css)
     && html.indexOf('</main>') < html.indexOf('<script id="loading-inert">document.querySelector("main").inert = true;</script>'),
     'loading: nothing is seen before data-on; then the page under the card is dimmed, and inert');
}

const card = doc.querySelector('#loading');
const under = doc.querySelector('main');
under.inert = true;
let cardAtStatus = null;
{
  const base = globalThis.fetch;
  globalThis.fetch = async (path, ...rest) => {
    if (path === '/api/status' && cardAtStatus === null) cardAtStatus = card.hidden;
    return base(path, ...rest);
  };
}
const routed = [];
globalThis.window.addEventListener = (t, f) => { if (t === 'hashchange') routed.push(f); };
await import(join(root, 'web', 'app.js'));
await new Promise((r) => setTimeout(r, 50));
ok(true, 'app.js bootstraps without throwing');
ok(cardAtStatus === false && card.hidden === true && under.inert === false,
   'loading: up until the first status is drawn, then gone, and the page takes clicks');
ok(githubCalls.length === 0, 'updates: a stick running a non-release image never contacts GitHub');

{
  /* The whole-flash button follows the same rule as the backup, and a redraw
     of the page does not give it back while a download runs. */
  const keep = S.FW;
  const go = doc.querySelector('#flash-go');
  const note = doc.querySelector('#flash-locked');
  const draw = (defaultauth) => { S.FW = { defaultauth, authsaved: true }; for (const f of routed) f(); };

  draw(true);
  ok(routed.length > 0 && go.disabled === true && note.hidden === false,
     'flash backup: off, and the page says why, under the built-in password');
  draw(false);
  ok(go.disabled === false && note.hidden === true, 'flash backup: on with a password of the owner');
  go.dataset.busy = '1';
  draw(false);
  ok(go.disabled === true, 'flash backup: stays off through a redraw while a download runs');
  delete go.dataset.busy;
  draw(false);
  S.FW = keep;
}

{
  /* Removing an SSH key sends the line as it was listed beside its number, so
     the daemon can refuse a list that is out of date; a refusal is shown and
     the list is read again. */
  const { delSshKey } = await import(join(root, 'web', 'app.js'));
  const keep = { fetch: globalThis.fetch, confirm: globalThis.confirm };
  const LINE = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5+/AAAAI= me@laptop';
  let sent = null, lists = 0;
  globalThis.confirm = () => true;
  globalThis.fetch = async (path, init) => {
    if (path !== '/api/sshkeys') return keep.fetch(path, init);
    if (!init || init.method !== 'POST') { lists++; return { ok: true, status: 200, json: async () => ({ path: 'x', keys: [] }) }; }
    sent = new URLSearchParams(init.body);
    return { ok: false, status: 409, json: async () => ({ ok: false, error: 'the key list has changed; nothing was removed' }) };
  };
  await delSshKey(1, LINE);
  ok(sent && sent.get('delete') === '1' && sent.get('line') === LINE, 'ssh keys: a removal sends the line as listed with its number');
  ok(/the key list has changed/.test(textOf(doc.querySelector('#sshkey-out'))) && lists === 1,
     'ssh keys: a refused removal says why and reads the list again');
  Object.assign(globalThis, keep);
}

{
  /* System, Access, Host names: the list is what /api/hosts gives, an add is
     checked in the page before it is sent, removing the name the page is open
     at asks first (location.hostname is stick.example here), and a removal
     sends the name as listed beside its number. */
  const H = await import(join(root, 'web', 'hosts.js'));
  const keep = { fetch: globalThis.fetch, confirm: globalThis.confirm };
  let names = ['stick.example', 'other.example.com'];
  const sent = [];
  let asked = [];
  globalThis.confirm = (t) => { asked.push(t); return false; };
  globalThis.fetch = async (path, init) => {
    if (path !== '/api/hosts') return keep.fetch(path, init);
    if (!init || init.method !== 'POST') {
      return { ok: true, status: 200, json: async () => ({ path: 'x', max: 16, hosts: names.map((name, i) => ({ i, name })) }) };
    }
    const f = new URLSearchParams(init.body);
    sent.push(f);
    if (f.has('delete')) {
      if (names[Number(f.get('delete'))] !== f.get('name')) {
        return { ok: false, status: 409, json: async () => ({ ok: false, error: 'the list has changed; nothing was removed' }) };
      }
      names = names.filter((_, i) => i !== Number(f.get('delete')));
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    }
    names.push(f.get('name').toLowerCase());
    return { ok: true, status: 200, json: async () => ({ ok: true, name: f.get('name').toLowerCase() }) };
  };
  H.wireHosts();
  H.lockHosts(false);
  await H.renderHosts();
  const rows = () => (doc.querySelector('#hosts').children[0] || { children: [] }).children;
  const btn = (li) => li.children.find((c) => c.tagName === 'button');
  ok(rows().length === 2 && /other\.example\.com/.test(rows()[1].textContent), 'host names: the list shows every name');
  ok(/you are using this name/.test(rows()[0].textContent) && !/you are using/.test(rows()[1].textContent),
     'host names: the name the page is open at is marked');
  const input = doc.querySelector('#host-new');
  const add = doc.querySelector('#host-add');
  const type = (v) => { input.value = v; input.oninput(); };
  type('*.example.com');
  ok(add.disabled && /no wildcards/.test(textOf(doc.querySelector('#host-out'))), 'host names: a wildcard blocks Add and says why');
  type('192.168.1.5');
  ok(add.disabled && /IP address/.test(textOf(doc.querySelector('#host-out'))), 'host names: an IP address blocks Add');
  type('Other.Example.com');
  ok(add.disabled && /already in the list/.test(textOf(doc.querySelector('#host-out'))), 'host names: a duplicate blocks Add, whatever the case');
  type('new.example.net');
  ok(!add.disabled && textOf(doc.querySelector('#host-out')) === '', 'host names: a good name enables Add');
  H.lockHosts(true);
  ok(add.disabled && doc.querySelector('#host-locked').hidden === false, 'host names: the built-in password locks adding');
  H.lockHosts(false);
  ok(!add.disabled, 'host names: and unlocks it again');
  await add.onclick();
  ok(sent.length === 1 && sent[0].get('name') === 'new.example.net' && !sent[0].has('delete'), 'host names: Add posts the name');
  ok(rows().length === 3 && /Added/.test(textOf(doc.querySelector('#host-out'))) && input.value === '' && add.disabled,
     'host names: the list is read again and the field cleared after an add');
  /* Removing the current name: asked first, and a no sends nothing. */
  await btn(rows()[0]).onclick();
  ok(asked.length === 1 && /stick\.example/.test(asked[0]) && /IP address/.test(asked[0]) && sent.length === 1,
     'host names: removing the name in use warns, and No sends nothing');
  globalThis.confirm = (t) => { asked.push(t); return true; };
  await btn(rows()[0]).onclick();
  const dl = sent[sent.length - 1];
  ok(dl.get('delete') === '0' && dl.get('name') === 'stick.example' && rows().length === 2,
     'host names: Yes removes it, sending the name beside its number');
  asked = [];
  await btn(rows()[0]).onclick();
  ok(asked.length === 0 && sent[sent.length - 1].get('name') === 'other.example.com' && rows().length === 1,
     'host names: another name is removed without a question');
  names = ['changed.example.com', 'other2.example.com'];
  await H.renderHosts();
  names = ['x.example.com', 'changed.example.com'];
  await btn(rows()[0]).onclick();
  ok(/the list has changed/.test(textOf(doc.querySelector('#host-out'))) && rows().length === 2,
     'host names: a refused removal says why and reads the list again');
  Object.assign(globalThis, keep);
}

{
  /* The session watcher: a 401 from the stick ends the page, any other answer does not. */
  const { watchSession } = await import(join(root, 'web', 'app.js'));
  const g = {
    location: { origin: 'http://192.168.1.1', hash: '#config/vlan', href: '/' },
    fetch: async (u) => ({ status: u === '/ok' ? 200 : 401,
                           url: u === 'gh' ? 'https://api.github.com/x' : 'http://192.168.1.1' + u }),
  };
  watchSession(g);
  await g.fetch('/ok');
  ok(g.location.href === '/', 'session: a 200 leaves the page where it is');
  await g.fetch('gh');
  ok(g.location.href === '/', 'session: a 401 from another site is not the stick');
  await g.fetch('/api/status');
  ok(g.location.href === '/login#config/vlan', 'session: a 401 from the stick goes to the sign-in page, keeping the view');
  const once = g.fetch;
  watchSession(g);
  ok(g.fetch === once, 'session: wrapping twice wraps once');
}
{
  const { loginOutcome, signIn, readPonState, readDeviceName, DEVICE_TEXT } = await import(join(root, 'web', 'login.js'));
  for (const [state, label] of [['registered', 'Fibre: registered'],
    ['not_registered', 'Fibre: not registered'], ['unknown', 'Fibre: status unknown'],
    ['unexpected', null]]) {
    ok(await readPonState(async () => ({ status: 200, json: async () => ({ state }) })) === label,
      'sign-in PON: ' + state);
  }
  ok(await readPonState(async () => ({ status: 204 })) === null, 'sign-in PON: off hides state');
  {
    const nm = async (j, status = 200) => readDeviceName(async () => ({ status, json: async () => j }));
    ok(await nm({ name: 'Garage 2IY3' }) === 'Garage 2IY3', 'sign-in name: the saved name');
    ok(await nm({ name: '  <b>x</b> ' }) === '<b>x</b>', 'sign-in name: trimmed, and text only (set as textContent)');
    ok(await nm({ name: '' }) === DEVICE_TEXT && await nm({}) === DEVICE_TEXT && await nm({ name: 5 }) === DEVICE_TEXT,
       'sign-in name: none saved falls back to the fixed words');
    ok(await nm({ name: 'x' }, 500) === DEVICE_TEXT, 'sign-in name: an error answer falls back');
    ok(await readDeviceName(async () => { throw new Error('unavailable'); }) === DEVICE_TEXT, 'sign-in name: no answer falls back');
    const lh = readFileSync(join(root, 'web', 'login.html'), 'utf8');
    ok(/<title>Sign in<\/title>/.test(lh) && /<p class="device"><\/p>/.test(lh), 'sign-in name: the served page has no fixed name to flash');
  }
  ok(await readPonState(async () => { throw new Error('unavailable'); }) === null, 'sign-in PON: old firmware hides state');
  ok(loginOutcome(200, { ok: true }).ok, 'sign-in: 200 with ok is a sign-in');
  ok(loginOutcome(401, { ok: false, error: 'wrong username or password' }).text === 'Wrong username or password.',
     'sign-in: a wrong password says so, as a sentence');
  ok(loginOutcome(403, null).text === 'The stick answered 403.', 'sign-in: an answer that is not JSON gives the status');
  let sent = null;
  const out = await signIn('admin', 'p&ss=1', async (path, init) => {
    sent = { path, init };
    return { status: 200, json: async () => ({ ok: true }) };
  });
  ok(out.ok && sent.path === '/api/login' && sent.init.method === 'POST'
     && new URLSearchParams(sent.init.body).get('password') === 'p&ss=1',
     'sign-in: posts the credential to /api/login, form-encoded');
}

/* --- following a reboot ----------------------------------------------------- */
{
  const fw = await import(join(root, 'web', 'firmware.js'));
  const { rebootView: view, rebootLoop: loop, REBOOT_EXPECTED_S: EXP } = fw;
  let v = view('stopping', 0);
  ok(v.pct === 0 && /Shutting down/.test(v.text) && !v.reload, 'reboot: it starts at 0 %, shutting down');
  v = view('starting', Math.round(EXP / 2));
  ok(v.pct === 50 && /Starting up\./.test(v.text), 'reboot: the bar is the time gone against the measured reboot');
  v = view('starting', EXP + 30);
  ok(v.pct === 95 && /longer than usual/.test(v.text) && !v.reload, 'reboot: past the expected time it waits at 95 %');
  v = view('starting', 300);
  ok(v.reload && /reverts to the committed one/.test(v.text) && /keeps trying/.test(v.text),
     'reboot: after 5 minutes it says why, offers Reload and keeps trying');
  v = view('stopping', 60);
  ok(v.reload && /still answers after 60 s/.test(v.text), 'reboot: a stick that never went down is called out');
  v = view('back', 70);
  ok(v.pct === 100 && /sign-in page/.test(v.text), 'reboot: back is 100 % and heads for the sign-in page');
  v = view('stopped', 900);
  ok(v.reload && /stopped following/.test(v.text), 'reboot: giving up says so and offers Reload');

  /* A fake clock: each nap moves it 2 s, each probe answers from a script. */
  const run = async (answers) => {
    let t = 0, gone = 0, i = 0;
    const shown = [];
    const end = await loop({
      probe: async () => (i < answers.length ? answers[i++] : answers[answers.length - 1]),
      sleep: async (ms) => { t += ms; },
      now: () => t,
      go: () => { gone++; },
    }, (x) => shown.push(x));
    return { end, gone, shown, t };
  };
  let r = await run([true, true, false, false, false, true]);
  ok(r.end === 'back' && r.gone === 1, 'reboot: up, down, up again opens the page once');
  ok(/Shutting down/.test(r.shown[1].text) && /Starting up/.test(r.shown[3].text)
     && r.shown[r.shown.length - 1].pct === 100, 'reboot: the words follow the phases, ending at 100 %');
  ok(r.shown.every((x, k) => k === 0 || x.pct >= r.shown[k - 1].pct), 'reboot: the bar never goes backwards');
  r = await run([true, true, true, true]);
  ok(r.end === 'back' || r.end === 'stopped', 'reboot: a stick that keeps answering does not loop forever');
  ok(r.end === 'stopped' && r.gone === 0, 'reboot: and the page is not reopened as if it had rebooted');
  r = await run([false]);
  ok(r.end === 'stopped' && r.gone === 0 && r.t >= 900000, 'reboot: a stick that never comes back stops after 15 minutes');

  const html = readFileSync(join(root, 'web', 'index.html'), 'utf8');
  for (const id of ['reboot-dialog', 'reboot-secs', 'reboot-bar', 'reboot-fill', 'reboot-text', 'reboot-acts', 'reboot-reload']) {
    ok(html.includes(`id="${id}"`), `reboot: index.html has #${id}`);
  }

  /* The dialog itself, driven through the page with the same fakes. */
  let t = 0, gone = 0, i = 0;
  const seq = [true, false, true];
  Object.assign(fw.rebootDeps, {
    probe: async () => seq[Math.min(i++, seq.length - 1)],
    sleep: async (ms) => { t += ms; }, now: () => t, go: () => { gone++; },
  });
  const { S: St } = await import(join(root, 'web', 'state.js'));
  await fw.followReboot();
  ok(St.REBOOTING === true && gone === 1 && doc.querySelector('#reboot-fill').style.width === '100%'
     && /sign-in page/.test(doc.querySelector('#reboot-text').textContent)
     && doc.querySelector('#reboot-acts').hidden === true,
     'reboot: the dialog fills the bar, says where it goes, and the status poll stays off');
  const before = gone;
  await fw.followReboot();
  ok(gone === before, 'reboot: a second request while following starts no second loop');
}

/* --- following a write -------------------------------------------------- */
{
  const fw = await import(join(root, 'web', 'firmware.js'));
  const run = async (answers) => {
    let i = 0, naps = 0;
    const out = doc.querySelector('#fwout');
    out.textContent = '';
    await fw.followLoop('1', {
      get: async () => {
        const a = answers[Math.min(i++, answers.length - 1)];
        if (a === 'fail') throw new Error('HTTP 503');
        return a;
      },
      sleep: async () => { naps++; },
    });
    return { text: textOf(out), polls: i, naps };
  };
  const done = { write: { state: 'ok', slot: '1', rc: '', log: 'fwu: done' } };
  let r = await run(['fail', 'fail', done]);
  ok(/written and read back/.test(r.text) && r.polls === 3 && r.naps === 2,
     'write follow: failed polls are unknown, the loop keeps asking and ends on the real status');
  r = await run(['fail', { write: { state: 'running', slot: '1', rc: '', log: 'erasing' } }, 'fail', done]);
  ok(/written and read back/.test(r.text) && r.polls === 4, 'write follow: running, then a failed poll, then ok');
  r = await run(['fail']);
  ok(r.polls === fw.WRITE_LOST_POLLS && /Lost contact/.test(r.text) && !/written/.test(r.text),
     'write follow: a stick that never answers stops after the bound, and never says written');
  r = await run([{ write: { state: 'failed', slot: '1', rc: '3', log: '' } }]);
  ok(/failed \(exit 3\)/.test(r.text) && !/written/.test(r.text), 'write follow: a failed write is reported as failed');
  r = await run([{ write: { state: 'failed', slot: '1', rc: '', log: '' } }]);
  ok(/failed\./.test(r.text) && !/exit/.test(r.text) && !/written/.test(r.text),
     'write follow: a failed write with no exit code (a vanished writer) ends the loop as failed');
  r = await run([{ write: { state: 'unknown', slot: '1', rc: '', log: '' } }]);
  ok(r.polls === 1 && /ended without recording a result/.test(r.text) && /unknown/.test(r.text) && !/written/.test(r.text),
     'write follow: a writer that is gone with no result ends the loop as unknown, not failed');
  r = await run([{ env: {} }]);
  ok(/written/.test(r.text) && r.polls === 1, 'write follow: an answered poll with no write state is the blocking starter, finished');
}

/* --- the question before a change (dom.js ask) ---------------------------- */
{
  const { ask, el } = await import(join(root, 'web', 'dom.js'));
  const html = readFileSync(join(root, 'web', 'index.html'), 'utf8');
  for (const id of ['ask-dialog', 'ask-head', 'ask-body', 'ask-ok', 'ask-cancel'])
    ok(html.includes(`id="${id}"`), `ask: index.html has #${id}`);

  /* No modal dialog: confirm() gets the question as it always did. */
  const keep = globalThis.confirm;
  let seen = '';
  globalThis.confirm = (t) => { seen = t; return true; };
  ok(await ask('Remove this key?\n\nGone.\n\nContinue?', { badgeText: '\u25AE Live' }) === true
     && seen === '\u25AE Live\n\nRemove this key?\n\nGone.\n\nContinue?',
     'ask: without a modal dialog, confirm() asks the same text');
  globalThis.confirm = keep;

  const dlg = doc.querySelector('#ask-dialog');
  dlg.open = false;
  dlg.showModal = () => { dlg.open = true; };
  dlg.close = () => { dlg.open = false; };
  const badge = el('span', 'cost');
  let p = ask('Remove this key?\n\nWhoever holds it can no longer log in.\n\nContinue?',
    { action: 'Remove key', danger: true, badge });
  const head = doc.querySelector('#ask-head');
  ok(dlg.open && head.children[0] === badge && textOf(head.children[1]) === 'Remove this key?'
     && doc.querySelector('#ask-body').children.length === 1
     && textOf(doc.querySelector('#ask-body')) === 'Whoever holds it can no longer log in.',
     'ask: the badge and the question head the dialog, and the closing Continue? goes');
  ok(dlg.getAttribute('aria-labelledby') === 'ask-head' && dlg.getAttribute('aria-label') === null,
     'ask: a heading names the dialog');
  ok(doc.querySelector('#ask-ok').textContent === 'Remove key' && doc.querySelector('#ask-ok').className === 'danger',
     'ask: the button says what it does, in red for a change that cannot be taken back');
  doc.querySelector('#ask-ok').onclick();
  ok(await p === true && !dlg.open, 'ask: the button answers yes and closes the dialog');

  p = ask('The address changes now. Continue?', { action: 'Change the address' });
  ok(head.hidden === true && textOf(doc.querySelector('#ask-body')) === 'The address changes now.',
     'ask: a single paragraph has no heading, and loses its Continue?');
  ok(dlg.getAttribute('aria-label') === 'Change the address' && dlg.getAttribute('aria-labelledby') === null,
     'ask: with no heading the dialog is named by its action');
  let prevented = false;
  dlg.oncancel({ preventDefault: () => { prevented = true; } });
  ok(await p === false && prevented && !dlg.open, 'ask: Escape answers no');

  p = ask('Cancel?\n\nIt stops.', { back: 'Keep it' });
  ok(doc.querySelector('#ask-cancel').textContent === 'Keep it', 'ask: the other button can be named');
  doc.querySelector('#ask-cancel').onclick();
  ok(await p === false, 'ask: and answers no');
  delete dlg.showModal;
}

/* --- the stock value offered for an empty identity key ------------------- */
{
  const { renderValue } = await import(join(root, 'web', 'config.js'));
  const { EDITS: Ed } = await import(join(root, 'web', 'state.js'));
  const keptV = S.VALUES, keptFw = S.FW, keptS = S.SETTINGS;
  S.SETTINGS = Object.fromEntries(SETT.map((r) => [r.name, r]));
  /* What the row of `name` draws with these stored values. */
  const draw = (name, values, on = false, readonly = false) => {
    S.VALUES = { ...keptV, ONU_HW_VERSION: undefined, ONU_VENDOR_ID: undefined, HW_HWVER: undefined,
      PON_VENDOR_ID: undefined, GPON_SN: 'ODIX12345678', ...values };
    S.FW = { ...keptFw, switches: { 'omci-identity.on': on } };
    const box = renderValue(S.SCHEMA.find((r) => r.name === name), S.VALUES[name], readonly);
    const r = { box, input: null, use: null, aside: null };
    walk(box, (x) => {
      if (x.tagName === 'input') r.input = x;
      if (x.tagName === 'button' && x.textContent === 'Use this value') r.use = x;
      if (x.classList && x.classList.contains('s-aside') && /The stock firmware has/.test(textOf(x))) r.aside = x;
    });
    return r;
  };
  const none = (name, values) => { const d = draw(name, values); return !d.use && !d.aside; };
  Ed.clear();
  /* The fixed entity answers come empty while the built-in login is in force. */
  const auth = keptFw.defaultauth;
  const fixed = (v, on) => { keptFw.defaultauth = on; return draw('OMCI_FIXED_ME', { OMCI_FIXED_ME: v }).box; };
  ok(!fixed('', true).classList.contains('s-table') && /Not shown until the reboot/.test(textOf(fixed('', true))),
     'fixed entities: withheld under the built-in login, no empty table that a save would store');
  ok(fixed('', false).classList.contains('s-table') && fixed(undefined, true).classList.contains('s-table')
     && fixed('200:0011aa', true).classList.contains('s-table'), 'fixed entities: the table when the value was sent or is not set');
  keptFw.defaultauth = auth;
  const d = draw('ONU_HW_VERSION', { HW_HWVER: 'HW-2.1' });
  ok(d.use && d.aside.hidden !== true && /HW-2\.1.*\(HW_HWVER\)/.test(textOf(d.aside)), 'offer: an empty hardware version names the stock value and its key');
  ok(d.input.value === '' && Ed.size === 0, 'offer: drawing it fills in nothing and edits nothing');
  ok(/only while the stick reports the stored identity: that is off now/.test(textOf(d.aside)), 'offer: with the identity switch off it says the OLT is not told');
  const onText = textOf(draw('ONU_HW_VERSION', { HW_HWVER: 'HW-2.1' }, true).aside);
  ok(!/off now/.test(onText) && /The OLT reads it once it is saved and applied/.test(onText), 'offer: with the switch on it says when the OLT reads it');
  ok([textOf(d.aside), onText].every((t) => /A line that already works does not need it/.test(t)),
     'offer: with the switch on or off it says a working line does not need it');
  const imageS = S.SETTINGS;
  S.SETTINGS = {};
  ok(none('ONU_HW_VERSION', { HW_HWVER: 'HW-2.1' }), 'offer: none on a stock-based image, which reads its own key');
  S.SETTINGS = imageS;
  d.use.onclick();
  ok(d.input.value === 'HW-2.1' && Ed.get('ONU_HW_VERSION') === 'HW-2.1' && Ed.size === 1 && d.aside.hidden === true,
     'offer: the button makes it an unsaved edit of that field, and the offer goes');
  const again = draw('ONU_HW_VERSION', { HW_HWVER: 'HW-2.1' });
  ok(again.input.value === 'HW-2.1' && again.aside.hidden === true, 'offer: a redraw keeps the edit and no offer');
  again.input.value = '';
  again.input.oninput();
  ok(again.aside.hidden === false, 'offer: emptying the field brings it back');
  Ed.clear();
  ok(none('ONU_HW_VERSION', { HW_HWVER: 'HW-2.1', ONU_HW_VERSION: 'J1' }), 'offer: none beside a stored value');
  ok(!draw('ONU_HW_VERSION', { HW_HWVER: 'HW-2.1' }, false, true).use, 'offer: none on a read-only row');
  ok([undefined, '', '  ', 'RTL960x', '123456789012345', 'caf\u00e9', 'a<b'].every((v) => none('ONU_HW_VERSION', { HW_HWVER: v })),
     'offer: none for a missing, blank, placeholder, too long or unusable stock value');
  ok(draw('ONU_HW_VERSION', { HW_HWVER: '12345678901234' }).use && draw('ONU_HW_VERSION', { HW_HWVER: '1' }).use, 'offer: 1 and 14 characters are fine');
  const vid = draw('ONU_VENDOR_ID', { PON_VENDOR_ID: 'TEST' });
  vid.use.onclick();
  ok(Ed.get('ONU_VENDOR_ID') === 'TEST' && /\(PON_VENDOR_ID\)/.test(textOf(vid.aside)), 'offer: the vendor id takes the stock one that differs from the serial number');
  Ed.clear();
  ok(['ODIX', 'RTKG', 'ABC', 'ABCDE', ''].every((v) => none('ONU_VENDOR_ID', { PON_VENDOR_ID: v })),
     'offer: no vendor id that the serial number already gives, that is the stock default or is not 4 characters');
  S.VALUES = keptV;
  S.FW = keptFw;
  S.SETTINGS = keptS;
}

/* --- Undo on one field --------------------------------------------------- */
{
  const { renderValue } = await import(join(root, 'web', 'config.js'));
  const { EDITS: Ed } = await import(join(root, 'web', 'state.js'));
  const row = S.SCHEMA.find((r) => r.name === 'VLAN_MANU_TAG_VID');
  Ed.clear();
  const box = renderValue(row, '11');
  let input = null, undo = null;
  walk(box, (x) => {
    if (x.tagName === 'input') input = x;
    if (x.tagName === 'button' && x.classList.contains('s-undo')) undo = x;
  });
  ok(input && undo && undo.hidden === true, 'undo: a field with no edit shows no Undo');
  input.value = '12';
  input.oninput();
  ok(Ed.get('VLAN_MANU_TAG_VID') === '12' && undo.hidden === false, 'undo: an edit shows it');
  input.value = '11';
  input.oninput();
  ok(!Ed.has('VLAN_MANU_TAG_VID') && undo.hidden === true, 'undo: typing the stored value back hides it');
  input.value = '13';
  input.oninput();
  Ed.set('LAN_IP_ADDR', '10.0.0.2');
  undo.onclick();
  ok(!Ed.has('VLAN_MANU_TAG_VID') && Ed.get('LAN_IP_ADDR') === '10.0.0.2',
     'undo: drops this edit and keeps the others');
  Ed.clear();

  /* The reason a value is refused is written under the field, not only in a
     tooltip (odi-oss#457: Save greyed out with nothing to say why). */
  const box2 = renderValue(row, '11');
  let in2 = null, why2 = null;
  walk(box2, (x) => {
    if (x.tagName === 'input') in2 = x;
    if (x.classList && x.classList.contains('s-why')) why2 = x;
  });
  ok(in2 && why2 && why2.hidden === true && in2.getAttribute('aria-invalid') === null,
     'why: a field with a fine value shows no reason');
  in2.value = '5000';
  in2.oninput();
  ok(why2.hidden === false && why2.textContent !== '' && why2.textContent === in2.title
     && in2.getAttribute('aria-invalid') === 'true' && in2.getAttribute('aria-describedby') === why2.id,
     'why: a refused value says why under the field, as the tooltip does: ' + why2.textContent);
  in2.value = '12';
  in2.oninput();
  ok(why2.hidden === true && why2.textContent === '' && in2.getAttribute('aria-invalid') === null
     && in2.getAttribute('aria-describedby') === null, 'why: and clears it once the value is fine');
  Ed.clear();
}

/* --- get() with a timeout: a request with no answer gives up ------------- */
{
  const { get } = await import(join(root, 'web', 'dom.js'));
  const keep = globalThis.fetch;
  let seen = null;
  globalThis.fetch = (path, opts) => {
    seen = opts;
    return new Promise((resolve, reject) => {
      opts.signal.addEventListener('abort', () => reject(new Error('aborted')));
    });
  };
  let why = '';
  try { await get('/api/status', { timeout: 20 }); } catch (e) { why = e.message; }
  ok(why === '/api/status -> no answer in 0 s' && seen.signal.aborted,
     'get: a request with no answer is aborted after the timeout and says so');

  /* Headers in time, then a body that never comes: still given up. */
  globalThis.fetch = async (path, opts) => ({
    ok: true,
    json: () => new Promise((resolve, reject) => {
      opts.signal.addEventListener('abort', () => reject(new Error('aborted')));
    }),
  });
  why = '';
  try { await get('/api/status', { timeout: 20 }); } catch (e) { why = e.message; }
  ok(why === '/api/status -> no answer in 0 s', 'get: a body that stops coming is given up too');

  globalThis.fetch = async (path, opts) => { seen = opts; return { ok: true, json: async () => ({ fine: 1 }) }; };
  const quick = await get('/api/status', { timeout: 60000 });
  ok(quick.fine === 1 && !seen.signal.aborted, 'get: an answer in time is returned as before');
  await get('/api/values');
  ok(seen.signal instanceof AbortSignal, 'get: a request with no timeout of its own has a limit too');

  const { send } = await import(join(root, 'web', 'dom.js'));
  const { signIn, readPonState, readDeviceName } = await import(join(root, 'web', 'login.js'));
  const sent = [];
  const note = async (path, opts) => { sent.push(opts); return { ok: true, status: 200, json: async () => ({}) }; };
  globalThis.fetch = note;
  /* A phone browser from before AbortSignal.timeout(): it must still sign in and save. */
  const native = AbortSignal.timeout;
  AbortSignal.timeout = undefined;
  await send('/api/apply', { method: 'POST' });
  const clock = globalThis.setTimeout;
  let waits = 0;
  globalThis.setTimeout = (f, ms) => { waits = ms; return 0; };
  await signIn('a', 'b', note);
  globalThis.setTimeout = clock;
  ok(waits > 180000, 'limit: a sign-in outlasts the longest thing confd does before it: ' + waits);
  await readPonState(note);
  await readDeviceName(note);
  AbortSignal.timeout = native;
  ok(sent.length === 4 && sent[0].method === 'POST' && sent.every((o) => o.signal instanceof AbortSignal),
     'limit: send() and the three reads of the sign-in page are given up in time');
  globalThis.fetch = keep;

  /* A change given up says that it may have been made. */
  const realTimeout = globalThis.setTimeout;
  globalThis.setTimeout = (f) => { f(); return 0; };
  globalThis.fetch = async (path, opts) => { throw opts.signal.reason; };
  why = '';
  try { await send('/api/config', { method: 'POST' }); } catch (e) { why = e.message; }
  globalThis.setTimeout = realTimeout;
  globalThis.fetch = keep;
  ok(/^No answer in 200 s\. The stick may still have done it: reload/.test(why), 'limit: a change given up says it may have been made: ' + why);

  /* No request to the stick past the two helpers, and no upload without a limit. */
  const web = (f) => readFileSync(join(root, 'web', f), 'utf8');
  const bare = readdirSync(join(root, 'web'))
    .filter((f) => f.endsWith('.js') && f !== 'dom.js' && /(?<![\w.])fetch\('\/api\/|return fetch\(path/.test(web(f)));
  ok(!bare.length, 'limit: every request to the stick goes through get() or send(): ' + bare);
  ok(/xhr\.timeout = \d+;/.test(web('firmware.js')) && /xhr\.ontimeout = /.test(web('firmware.js')),
     'limit: the image upload has one too, and says so when it is hit');
  ok(/vlanPoll\(\{ facts, st, ports, at: Date\.now\(\) \}\)/.test(web('app.js')) && /dispatchEvent\(new Event\('omci-applied'\)\)/.test(web('save.js')),
     'since the change: the poll and a VLAN apply reach the VLAN card');
  ok(/get\('\/api\/firmware', \{ timeout: \d+ \}\)/.test(web('app.js'))
     && /get\('\/api\/netaddr', \{ timeout: acting \? \d+ : 10000 \}\)/.test(web('netaddr.js'))
     && /get\('\/api\/hostlink', \{ timeout: acting \? \d+ : 10000 \}\)/.test(web('hostlink.js')),
     'limit: the password check and the two trial dialog polls give up sooner');

  /* The read right after a trial started is lost: the next one still takes the
     page to the new address, and nothing names an address meanwhile. */
  {
    const was = { si: globalThis.setInterval, ci: globalThis.clearInterval, f: globalThis.fetch, l: globalThis.location, c: globalThis.confirm };
    const na = await import(join(root, 'web', 'netaddr.js'));
    const hl = await import(join(root, 'web', 'hostlink.js'));
    const turn = async () => { for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r)); };
    const st = { phase: 'steady', prev_ip: '10.0.0.1', new_LAN_IP_ADDR: '10.0.0.2' };
    let tick, lost = false;
    const went = [], sent = [];
    globalThis.clearInterval = () => {};
    globalThis.setInterval = (f) => { tick = f; return 1; };
    globalThis.fetch = async (path, o) => {
      const ans = (j) => ({ ok: true, status: 200, json: async () => j });
      if (o.method === 'POST') { sent.push(String(o.body)); lost = true; st.phase = 'trial'; Object.assign(st, { trial_id: '5.5', trial_deadline: '420' }); return ans({ ok: true }); }
      if (lost) { lost = false; throw new TypeError('Failed to fetch'); }
      if (path === '/api/hostlink') return ans({ supported: true, state: { phase: 'steady' }, serdes: { supported: true, state: { phase: 'steady' } }, uptime: '330' });
      return ans({ supported: true, state: { ...st }, via: '10.0.0.1', uptime: '330' });
    };
    na.deps.navigate = (u) => went.push(u);
    na.deps.probe = async () => true;
    await na.renderNetaddr();
    await na.startTrial([['LAN_IP_ADDR', '10.0.0.2']], doc.createElement('div'));
    await turn();
    const link = doc.querySelector('#netaddr-link');
    ok(!went.length && link.hidden && doc.querySelector('#netaddr-keep').disabled && na.netaddrActive(),
       'address trial: with the first read lost, the dialog names no address and offers no Keep');
    for (let i = 0; i < 3; i++) await tick();
    await turn();
    ok(went.join() === 'http://10.0.0.2/' && !link.hidden, 'address trial: and the next read still opens the new address: ' + went);
    na.stopFollow();
    Object.assign(st, { phase: 'steady', trial_id: '', trial_deadline: '' });
    for (let i = 0; i < 3; i++) await tick();
    na.deps.probe = null;
    /* The host port: which of the two trials it is does not depend on that read. */
    sent.length = 0;
    globalThis.confirm = () => true;
    hl.wireHostlink();
    doc.querySelector('#hostlink-sd-mode').value = 'hisgmii';
    await doc.querySelector('#hostlink-sd-try').onclick();
    lost = false;
    await doc.querySelector('#hostlink-keep').onclick();
    ok(sent.join() === 'action=serdes-try&mode=hisgmii,action=serdes-confirm', 'host port trial: Keep is of the trial that was started: ' + sent);
    Object.assign(globalThis, { setInterval: was.si, clearInterval: was.ci, fetch: was.f, confirm: was.c });
  }

  /* The poll beside a Keep waits as long as confd may take for the Keep, or the
     dialog says the address is gone while it is being stored. */
  const trial = { phase: 'trial', trial_id: '1.1', trial_deadline: '420', setting: 'on', prev_ip: '10.0.0.1', new_LAN_IP_ADDR: '10.0.0.1' };
  const was = { st: globalThis.setTimeout, si: globalThis.setInterval, ci: globalThis.clearInterval };
  for (const [mod, render, wire, bound] of [['netaddr', 'renderNetaddr', 'wireNetaddr', 30000], ['hostlink', 'renderHostlink', 'wireHostlink', 20000]]) {
    const m = await import(join(root, 'web', mod + '.js'));
    let tick, posted, waited = 0;
    globalThis.clearInterval = () => {};
    globalThis.setInterval = (f) => { tick = f; return 1; };
    globalThis.fetch = (path, o) => (o.method === 'POST' ? new Promise((r) => { posted = r; })
      : Promise.resolve({ ok: true, status: 200, json: async () => ({ supported: true, state: trial, via: '10.0.0.1', uptime: '330' }) }));
    m[wire]();
    await m[render]();
    const polled = async () => {
      waited = 0;
      globalThis.setTimeout = (f, ms) => { waited = ms; return 0; };
      for (let i = 0; i < 3; i++) await tick();
      globalThis.setTimeout = was.st;
      return waited;
    };
    const idle = await polled();
    const kept = doc.querySelector(`#${mod}-keep`).onclick();
    const busy = await polled();
    trial.phase = 'steady';
    posted({ json: async () => ({ ok: true }) });
    await kept;
    trial.phase = 'trial';
    ok(idle === 10000 && busy > bound, `limit: ${mod}, the poll beside a Keep outlasts it: ${idle}, ${busy}`);
  }
  Object.assign(globalThis, { setInterval: was.si, clearInterval: was.ci, fetch: keep });
}

/* --- the status poll: one at a time ------------------------------------ */
{
  const { oneAtATime } = await import(join(root, 'web', 'dom.js'));
  let calls = 0, release;
  const poll = oneAtATime(() => { calls++; return new Promise((r) => { release = r; }); });
  const first = poll();
  poll();
  ok(calls === 1, 'poll: a tick while a poll is still going starts no second one');
  release(7);
  ok(await first === 7, 'poll: the running poll still answers');
  poll();
  ok(calls === 2, 'poll: once it ended, the next tick polls again');
  release();
  const failing = oneAtATime(async () => { calls++; throw new Error('x'); });
  await failing().catch(() => {});
  await failing().catch(() => {});
  ok(calls === 4, 'poll: a poll that failed does not block the next one');

  /* app.js is not loaded here (it wires the whole page), so its source is
     held to the shape the cases above test. */
  const app = readFileSync(join(root, 'web', 'app.js'), 'utf8');
  ok(/const out = document\.documentElement\.dataset\.stale;\s+markFresh\(performance\.now\(\)\);\s+if \(out\) await renderHostlink\(\);/.test(app),
     'poll: the first answer after an outage asks again whether this is a safe-mode boot');
  ok(/const refresh = oneAtATime\(/.test(app)
     && /get\('\/api\/status', \{ timeout: POLL_READ_MS \}\)/.test(app)
     && (app.match(/get\('\/api\/omci\?cmd=[^']*', \{ timeout: POLL_READ_MS \}\)/g) || []).length === 4,
     'poll: refresh() runs one at a time and every read it waits for has a timeout');
}


/* --- an apply that was offered and not used outlives the next save --------- */
{
  const { save } = await import(join(root, 'web', 'save.js'));
  const keep = [globalThis.confirm, globalThis.fetch, S.SETTINGS, S.VALUES, S.FW];
  const out = doc.querySelector('#saveout');
  const sent = [];
  let answers = [];
  S.SETTINGS = Object.fromEntries(SETT.map((x) => [x.name, x]));
  S.VALUES = { ...S.VALUES, OMCI_UNKNOWN_ME_OK: '0', OMCI_PRIVATE_ME: '1', VLAN_MANU_TAG_VID: '10', VLAN_CFG_TYPE: '1', VLAN_MANU_MODE: '1', VLAN_MANU_TAG_PRI: '0', NTP_SERVER: '', GPON_DYING_GASP: '0' };
  S.FW = { switches: {} };
  let store = { ...S.VALUES };
  globalThis.confirm = () => true;
  globalThis.fetch = async (path, opts) => {
    const ans = (j) => ({ ok: true, status: 200, json: async () => j });
    if (path === '/api/config') {
      const kv = [...new URLSearchParams(opts.body)].filter(([k]) => k !== '_confirm');
      store = { ...store, ...Object.fromEntries(kv) };
      const needs = [...new Set(kv.map(([k]) => S.SETTINGS[k].action))];
      return ans({ results: kv.map(([name, value]) => ({ name, ok: true, value })), needs });
    }
    if (path === '/api/apply') { sent.push(String(opts.body)); return ans(answers.shift() || { ok: true, applied: true, output: '' }); }
    if (String(path).startsWith('/api/values')) return ans({ ...store });
    return keep[1](path, opts);
  };
  const put = async (k, v) => { EDITS.set(k, v); await save(); };
  const btns = (re) => out.children.filter((n) => n.tagName === 'button' && re.test(textOf(n)));
  const EARLIER = /Saved earlier and not applied from here yet/;
  out.textContent = '';
  EDITS.clear();

  await put('OMCI_UNKNOWN_ME_OK', '1');
  ok(btns(/^Apply now/).length === 1 && !EARLIER.test(out.textContent), 'offer: a save that re-registers the ONU offers Apply now');
  await put('NTP_SERVER', '192.0.2.1');
  ok(btns(/^Apply now/).length === 1 && EARLIER.test(out.textContent) && /ntpd restarted/.test(out.textContent),
     'offer: it stays after a later save of something else, and says that it is from before');
  EDITS.set('NTP_SERVER', '192.0.2.2');
  doc.querySelector('#discard').onclick();
  ok(btns(/^Apply now/).length === 1 && EARLIER.test(out.textContent) && !/ntpd restarted/.test(out.textContent) && EDITS.size === 0
     && doc.querySelector('#saveout-wrap').hidden === false, 'offer: and after Discard, in view');
  await put('OMCI_PRIVATE_ME', '0');
  ok(btns(/^Apply now/).length === 1 && !EARLIER.test(out.textContent), 'offer: a later save with an Apply now of its own replaces it, which applies both');
  answers = [{ ok: false, applied: false, deferred: true, output: '' }];
  await put('VLAN_MANU_TAG_VID', '20');
  ok(btns(/^Apply now/).length === 1 && !EARLIER.test(out.textContent) && /Apply now applies everything that waits/.test(out.textContent),
     'offer: VLAN keys held back by it: one Apply now, for both');
  answers = [{ ok: false, applied: false, error: 'busy' }];
  await btns(/^Apply now/)[0].onclick();
  await put('NTP_SERVER', '192.0.2.3');
  ok(btns(/^Apply now/).length === 1 && EARLIER.test(out.textContent), 'offer: one that came back from a failed apply stays too');
  await btns(/^Apply now/)[0].onclick();
  ok(btns(/./).length === 0 && !EARLIER.test(out.textContent) && sent.at(-1) === 'what=omci', 'offer: it goes once it is applied');
  await put('NTP_SERVER', '192.0.2.4');
  ok(btns(/./).length === 0 && !EARLIER.test(out.textContent), 'offer: and the next save brings nothing back');
  /* Applied by another button: nothing waits any more. */
  await put('OMCI_UNKNOWN_ME_OK', '0');
  await put('VLAN_MANU_TAG_VID', '30');
  ok(sent.at(-1) === 'what=omci-live' && btns(/^Apply now/).length === 0 && !EARLIER.test(out.textContent),
     'offer: gone when a live apply went through, which omcid refuses while an identity change waits');
  /* Not only the OMCI ones. */
  await put('GPON_DYING_GASP', '1');
  answers = [{ ok: false, applied: false, error: 'no' }];
  await put('NTP_SERVER', '192.0.2.5');
  await put('OMCI_ACCEPT_REBOOT', store.OMCI_ACCEPT_REBOOT === '1' ? '0' : '1');
  ok(btns(/^Reboot/).length === 1 && btns(/^Try again/).length === 1, 'offer: a Reboot and a failed service restart stay as well');
  await put('NTP_SERVER', '192.0.2.6');
  ok(btns(/^Reboot/).length === 1 && btns(/^Try again/).length === 0, 'offer: and the restart goes once a later save did it');
  /* Cleared of its error line, a Try again still says what it retries. */
  const names = () => btns(/^Try again/).map((b) => textOf(b).trim());
  const distinct = (n) => names().length === n && new Set(names()).size === n;
  for (const [k, v] of [['NTP_SERVER', '192.0.2.7'], ['SYSLOG_SERVER', '192.0.2.7']]) {
    answers = [{ ok: false, applied: false, error: 'no' }];
    await put(k, v);
  }
  doc.querySelector('#discard').onclick();
  ok(distinct(2) && names().some((n) => /ntpd/.test(n)) && names().some((n) => /syslogd/.test(n)),
     'offer: two failed restarts stay as two buttons that say which is which: ' + names().join(' | '));
  /* The dns action restarts them itself, for a server that is a name: nothing is left to retry then. */
  for (const [said, left] of [['nothing', 'ntpd,syslogd'], ['ntpd', 'syslogd'], ['ntpd syslogd', '']]) {
    answers = [{ ok: true, applied: true, output: `apply: dns restarted: ${said}` }];
    await put('DNS_SERVERS', store.DNS_SERVERS === '192.0.2.53' ? '192.0.2.54' : '192.0.2.53');
    const got = names().map((n) => /: (\w+)/.exec(n)[1]).sort().join();
    ok(got === left, `offer: a DNS apply that restarted ${said} leaves a Try again for: ${got || 'nothing'}`);
  }
  answers = [{ ok: false, applied: false, error: 'no' }, { ok: false, applied: false, error: 'no' }];
  EDITS.set('DNS_SERVERS', '192.0.2.55');
  await put('NTP_SERVER', '192.0.2.8');
  answers = [{ ok: true, applied: true, output: 'apply: dns restarted: ntpd' }];
  await btns(/^Try again: DNS/)[0].onclick();
  ok(names().length === 0, 'offer: and so does the Try again of the DNS apply: ' + (names().join(' | ') || 'none left'));
  {
    const { followUp } = await import(join(root, 'web', 'save.js'));
    const actions = [...new Set(SETT.map((x) => x.action))].filter((a) => !['none', 'reboot', '', 'action'].includes(a));
    answers = actions.map(() => ({ ok: false, applied: false, error: 'no' }));
    await followUp({ needs: actions }, ['VLAN_MANU_TAG_VID'], out);
    ok(distinct(actions.length) && !/undefined/.test(names().join()), 'offer: every action has a name of its own for that: ' + names().join(' | '));
    answers = [];
    for (const b of btns(/^Try again/)) await b.onclick();
  }
  /* Stored, but the values cannot be read back: what the save needs still comes. */
  const stub = globalThis.fetch;
  globalThis.fetch = async (path, opts) => {
    if (String(path).startsWith('/api/values')) throw new TypeError('Failed to fetch');
    return stub(path, opts);
  };
  const UNREAD = /could not be read back\. Reload the page to see them, but first use any Apply now, Try again or Reboot/;
  await put('OMCI_UNKNOWN_ME_OK', '1');
  ok(btns(/^Apply now/).length === 1 && UNREAD.test(out.textContent), 'read-back: a save whose values cannot be read back still offers Apply now, and says it');
  await put('GPON_DYING_GASP', '0');
  ok(btns(/^Reboot/).length === 1 && UNREAD.test(out.textContent), 'read-back: and Reboot');
  sent.length = 0;
  /* An image without the address trial: a save stores the address and applies it. */
  await (await import(join(root, 'web', 'netaddr.js'))).renderNetaddr();
  await put('LAN_IP_ADDR', '192.0.2.77');
  ok(sent.join() === 'what=network' && /Continue on http:\/\/192\.0\.2\.77/.test(out.textContent) && S.VALUES.LAN_IP_ADDR === '192.0.2.77',
     'read-back: and a live apply runs, with the address that was stored: ' + sent.join());
  S.SETTINGS = {};
  globalThis.fetch = async (path, opts) => (path === '/api/config'
    ? { ok: true, status: 200, json: async () => ({ results: [{ name: 'LOID', ok: true, value: 'x' }], apply: 'restart:omci' }) }
    : globalThis.fetch.stub(path, opts));
  globalThis.fetch.stub = async () => { throw new TypeError('Failed to fetch'); };
  await put('LOID', 'x');
  ok(btns(/^Apply now: restarts OMCI/).length === 1, 'read-back: and on a stock-based image');
  out.textContent = '';
  EDITS.clear();
  [globalThis.confirm, globalThis.fetch, S.SETTINGS, S.VALUES, S.FW] = keep;
  renderAll();
}

/* --- a field put back to its old value while the save runs ----------------- */
{
  const { save } = await import(join(root, 'web', 'save.js'));
  const keep = [globalThis.fetch, S.SETTINGS, S.VALUES, S.FW, globalThis.confirm];
  let store, during;
  globalThis.confirm = () => true;
  S.SETTINGS = Object.fromEntries(SETT.map((x) => [x.name, x]));
  S.FW = { switches: {} };
  globalThis.fetch = async (path, opts) => {
    const ans = (j) => ({ ok: true, status: 200, json: async () => j });
    if (path === '/api/config') {
      during();
      const kv = [...new URLSearchParams(opts.body)];
      Object.assign(store, Object.fromEntries(kv));
      return ans({ results: kv.map(([name, value]) => ({ name, ok: true, value })), needs: [] });
    }
    if (path === '/api/values') return ans({ ...store });
    return keep[0](path, opts);
  };
  const run = async (held, edits, act) => {
    store = { ...keep[2], ...held };
    S.VALUES = { ...store };
    EDITS.clear();
    for (const [k, v] of Object.entries(edits)) EDITS.set(k, v);
    renderAll();
    during = act;
    await save();
    return JSON.stringify([...EDITS]);
  };
  const all = (n) => [n, ...(n.children || []).flatMap(all)];
  const field = (k) => ['#set-expert', '#set-services'].flatMap((h) => all(doc.querySelector(h)))
    .find((n) => ['input', 'select'].includes(n.tagName) && n.dataset.name === k);
  const type = (k, v) => () => { const f = field(k); f.value = v; f.oninput(); };
  let left = await run({ OMCI_UNKNOWN_ME_OK: '0' }, { OMCI_UNKNOWN_ME_OK: '1' }, type('OMCI_UNKNOWN_ME_OK', '0'));
  ok(store.OMCI_UNKNOWN_ME_OK === '1' && left === '[["OMCI_UNKNOWN_ME_OK","0"]]', 'undone during a save: the old value is a change to save now: ' + left);
  left = await run({ NTP_SERVER: '' }, { NTP_SERVER: '192.0.2.1' }, type('NTP_SERVER', ''));
  ok(left === '[["NTP_SERVER",""]]', 'undone during a save: also an empty one: ' + left);
  left = await run({ OMCI_UNKNOWN_ME_OK: '0' }, { OMCI_UNKNOWN_ME_OK: '1' }, () => {});
  ok(left === '[]', 'undone during a save: nothing is left when nothing was touched: ' + left);
  /* The field that goes away with the choice another one makes is not undone. */
  left = await run({ VLAN_CFG_TYPE: '1', VLAN_MANU_MODE: '1', VLAN_MANU_TAG_PRI: '0' }, { VLAN_MANU_TAG_PRI: '3' },
    () => { EDITS.set('VLAN_CFG_TYPE', '0'); EDITS.delete('VLAN_MANU_TAG_PRI'); });
  ok(left === '[["VLAN_CFG_TYPE","0"]]', 'undone during a save: a key the new choice does not use stays out: ' + left);
  /* A field the stick has no value for: the store leaves the key out. */
  S.VALUES = { ...keep[2] };
  delete S.VALUES.OMCI_POTS_SLOT_ID;
  EDITS.clear();
  renderAll();
  type('OMCI_POTS_SLOT_ID', '9')();
  left = JSON.stringify([...EDITS]);
  type('OMCI_POTS_SLOT_ID', '')();
  ok(left === '[["OMCI_POTS_SLOT_ID","9"]]' && !EDITS.size, 'an unset field typed in and emptied again is no change: ' + JSON.stringify([...EDITS]));
  EDITS.clear();
  doc.querySelector('#saveout').textContent = '';
  [globalThis.fetch, S.SETTINGS, S.VALUES, S.FW, globalThis.confirm] = keep;
  renderAll();
}

/* --- a page opened by name over the management VLAN ------------------------- */
{
  const { save } = await import(join(root, 'web', 'save.js'));
  const na = await import(join(root, 'web', 'netaddr.js'));
  const keep = [globalThis.confirm, globalThis.fetch, S.SETTINGS, S.VALUES, S.FW, API['/api/netaddr'], globalThis.location.hostname];
  const out = doc.querySelector('#saveout');
  let asked, posts;
  S.SETTINGS = Object.fromEntries(SETT.map((x) => [x.name, x]));
  S.FW = { switches: {}, mgmt_vlan: true };
  globalThis.confirm = (t) => { asked.push(t); return false; };
  globalThis.fetch = async (path, opts) => {
    if (opts && opts.method === 'POST') { posts++; return { ok: true, status: 200, json: async () => ({ results: [], needs: [] }) }; }
    return keep[1](path, opts);
  };
  globalThis.location.hostname = 'stick.lan';
  for (const [via, said] of [['192.168.40.2', true], ['192.168.1.1', false]]) {
    API['/api/netaddr'] = { supported: true, state: { phase: 'steady' }, via, uptime: '9' };
    await na.renderNetaddr();
    for (const v of ['200', '0']) {
      S.VALUES = { ...keep[3], LAN_IP_ADDR: '192.168.1.1', LAN_SUBNET: '255.255.255.0', LAN_ROUTES: '', MGMT_VLAN: '100', MGMT_VLAN_ADDR: '192.168.40.2/30' };
      asked = []; posts = 0;
      EDITS.clear();
      EDITS.set('MGMT_VLAN', v);
      await save();
      ok(said ? asked.length === 1 && /open over the management VLAN/.test(asked[0]) && !posts : !asked.length && posts === 1,
         `management VLAN: ${v} from a page opened by name on ${via}: ${said ? 'asked first' : 'no question'}`);
    }
  }
  out.textContent = '';
  EDITS.clear();
  [globalThis.confirm, globalThis.fetch, S.SETTINGS, S.VALUES, S.FW, API['/api/netaddr'], globalThis.location.hostname] = keep;
  await na.renderNetaddr();
  renderAll();
}

/* --- a save that would take a waiting VLAN change along says so first ------- */
{
  const { save } = await import(join(root, 'web', 'save.js'));
  const keep = [globalThis.confirm, globalThis.fetch, S.SETTINGS, S.VALUES, S.FW];
  const out = doc.querySelector('#saveout');
  const TAG = { VLAN_CFG_TYPE: '1', VLAN_MANU_MODE: '1', VLAN_MANU_TAG_VID: '20', VLAN_MANU_TAG_PRI: '0', VLAN_MANU_OUTER_VID: '', SVLAN_TPID_8100: '0' };
  /* omcicli vlan: the last line names what is stored and does not run. */
  const says = (names) => ({ ok: true, raw: 'vlan mode   1 (manual tagging on)\nvlan type   1\n' + (names ? `not applied ${names} (apply.sh omci)\n` : '') });
  let asked, sent, reads, yes, vlan, store, during, refuse;
  S.SETTINGS = Object.fromEntries(SETT.map((x) => [x.name, x]));
  globalThis.confirm = (t) => { asked.push(t); return yes; };
  globalThis.fetch = async (path, opts) => {
    const ans = (j) => ({ ok: true, status: 200, json: async () => j });
    if (opts && opts.method === 'POST') {
      sent.push(path === '/api/config' ? 'write' : String(opts.body));
      if (path !== '/api/config') return ans({ ok: true, applied: true, output: '' });
      const all = [...new URLSearchParams(opts.body)];
      const kv = all.filter(([k]) => k !== refuse);
      store = { ...store, ...Object.fromEntries(kv) };
      return ans({ results: all.map(([name, value]) => (name === refuse ? { name, ok: false, error: 'no' } : { name, ok: true, value })),
        needs: [...new Set(kv.map(([k]) => S.SETTINGS[k].action))] });
    }
    /* The card of Config, VLAN reads it again after the apply. */
    if (path === '/api/omci?cmd=vlan') { if (!sent.length) { reads++; if (during) during(); } if (vlan instanceof Error) throw vlan; return ans(vlan); }
    if (path === '/api/values') return ans({ ...store });
    return keep[1](path, opts);
  };
  const run = async (edits, answer, { held = {}, page = {}, fw = { outer_vid: true }, accept = true, meanwhile = null, no = '' } = {}) => {
    during = meanwhile; refuse = no; asked = []; sent = []; reads = 0; yes = accept; vlan = answer;
    store = { ...keep[3], ...TAG, OMCI_MCAST_VID: '', RTK_DEVINFO_SPECVER: '', OMCI_UNKNOWN_ME_OK: '0', NTP_SERVER: '', ...held };
    S.VALUES = { ...store, ...page };
    S.FW = { switches: {}, ...fw };
    out.textContent = '';
    EDITS.clear();
    S.VLAN_PICK = null;
    for (const [k, v] of Object.entries(edits)) EDITS.set(k, v);
    await save();
  };
  const MC = { OMCI_MCAST_VID: '2104' };
  const SURE = /A VLAN change saved earlier is not applied yet, and this save applies it at once: /;
  const MAYBE = /If a VLAN change waits too, it is applied at once: /;
  const WENT = 'write,what=omci-live';

  for (const edits of [MC, { RTK_DEVINFO_SPECVER: '0x1102:0x10' }]) {
    const k = Object.keys(edits)[0];
    await run(edits, says('VLAN_MANU_TAG_VID'), { accept: false });
    ok(asked.length === 1 && SURE.test(asked[0]) && /then tags with VLAN 20\. If the OLT does not carry VLAN 20/.test(asked[0])
       && !sent.length && EDITS.has(k), `waiting VLAN: a save of ${k} says it before it writes, and Cancel writes nothing`);
    await run(edits, says('VLAN_MANU_TAG_VID'));
    ok(asked.length === 1 && sent.join() === WENT, `waiting VLAN: ${k}: accepted, it is saved and applied`);
    await run(edits, says(''));
    ok(!asked.length && sent.join() === WENT, `waiting VLAN: ${k}: no question with nothing waiting`);
  }
  /* A change that waits and is not of the VLAN, or that the stored choice does not read. */
  await run(MC, says('OMCI_MCAST_VID,RTK_DEVINFO_SPECVER'));
  ok(!asked.length && sent.join() === WENT, 'waiting VLAN: another key that waits brings no question');
  for (const [what, held, names, re] of [
    ['the rules of the OLT stay, a VLAN ID waits', { VLAN_CFG_TYPE: '0' }, 'VLAN_MANU_MODE,VLAN_MANU_TAG_VID,VLAN_MANU_OUTER_VID', null],
    ['the router tags, a VLAN ID waits', { VLAN_MANU_MODE: '0' }, 'VLAN_MANU_TAG_VID,VLAN_MANU_TAG_PRI', null],
    ['back to the rules of the OLT', { VLAN_CFG_TYPE: '0' }, 'VLAN_CFG_TYPE', /the VLAN rules of the OLT then apply/],
    ['the router tags, from now on', { VLAN_MANU_MODE: '0' }, 'VLAN_MANU_MODE', /the stick then changes no tag/],
    ['the same, stored with a leading zero', { VLAN_CFG_TYPE: '01', VLAN_MANU_MODE: '00' }, 'VLAN_MANU_MODE', /the stick then changes no tag/],
    ['both VLANs', { VLAN_MANU_OUTER_VID: '4001', SVLAN_TPID_8100: '1' }, 'VLAN_MANU_OUTER_VID',
      /then adds VLAN 4001 around VLAN 20, if it has started with SVLAN_TPID_8100\. If the OLT does not carry VLAN 4001/],
    ['the outer VLAN', { VLAN_MANU_MODE: '0', VLAN_MANU_OUTER_VID: '4001', SVLAN_TPID_8100: '1' }, 'VLAN_MANU_TAG_PRI', /then adds VLAN 4001 around the tag of the router/],
  ]) {
    await run(MC, says(names), { held });
    ok(re ? asked.length === 1 && SURE.test(asked[0]) && re.test(asked[0]) : !asked.length, `waiting VLAN: ${what}: ${re ? 'said' : 'no question'}`);
  }
  /* The save itself writes VLAN keys. */
  await run({ VLAN_MANU_TAG_PRI: '3' }, says('VLAN_MANU_TAG_VID'));
  ok(asked.length === 1 && SURE.test(asked[0]), 'waiting VLAN: a save of the priority says that the VLAN ID goes with it');
  await run({ VLAN_MANU_TAG_VID: '30' }, says('VLAN_MANU_TAG_VID'));
  ok(asked.length === 1 && /tags with VLAN 30 instead of 20/.test(asked[0]) && !SURE.test(asked[0]), 'waiting VLAN: a new VLAN ID in place of the one that waits is asked once, as before');
  /* Only a save that applies OMCI at once. */
  await run({ NTP_SERVER: '192.0.2.1' }, says('VLAN_MANU_TAG_VID'));
  ok(!asked.length && !reads, 'waiting VLAN: a save that omcid does not read asks neither the stick nor the user');
  await run({ OMCI_UNKNOWN_ME_OK: '1' }, says('VLAN_MANU_TAG_VID'));
  ok(!asked.length && !reads && sent.join() === 'write', 'waiting VLAN: nor one that only offers its Apply now, which asks');
  /* The stick refuses the key that interrupts the internet: the rest is live, and nothing was asked. */
  await run({ ...MC, OMCI_UNKNOWN_ME_OK: '1' }, says('VLAN_MANU_TAG_VID'), { no: 'OMCI_UNKNOWN_ME_OK' });
  {
    const b = out.children.filter((n) => n.tagName === 'button' && /^Apply now/.test(textOf(n)));
    ok(sent.join() === 'write' && b.length === 1 && MAYBE.test(textOf(out)), 'waiting VLAN: the key that interrupts is refused: the rest is offered, not applied: ' + sent.join());
    if (b.length) await b[0].onclick();
    ok(sent.join() === WENT, 'waiting VLAN: and its Apply now is the live one: ' + sent.join());
  }
  /* Not certain: said as such. */
  for (const [what, answer, opts] of [
    ['the stick does not answer', new TypeError('Failed to fetch')],
    ['omcicli fails', { ok: false, error: 'timed out', raw: '' }],
    ['an omcid that does not know the verb', { ok: true, raw: 'unknown command\n' }],
    ['a cut answer', { ...says(''), truncated: true }],
    ['a firmware from before the outer VLAN', says(''), { fw: { outer_vid: false } }],
  ]) {
    await run(MC, answer, opts);
    ok(asked.length === 1 && MAYBE.test(asked[0]) && sent.join() === WENT, `waiting VLAN: ${what}: the page says "if"`);
    ok(reads === (opts ? 0 : 1), `waiting VLAN: ${what}: the stick is ${opts ? 'not asked, an old omcid would load the store' : 'asked once'}`);
  }
  /* Stored by another page, or with flash set, after this one read the values. */
  await run(MC, says('VLAN_MANU_TAG_VID'), { page: { VLAN_MANU_TAG_VID: '10' } });
  ok(asked.length === 1 && /then tags with VLAN 20\./.test(asked[0]), 'waiting VLAN: the VLAN it names is the stored one, not the one this page read before: ' + asked[0]);
  await run(MC, says('VLAN_CFG_TYPE'), { held: { VLAN_CFG_TYPE: '0' }, page: { VLAN_CFG_TYPE: '1' } });
  ok(asked.length === 1 && /the VLAN rules of the OLT then apply/.test(asked[0]), 'waiting VLAN: so is the choice');
  /* Typed while the stick answers: not part of this save. */
  await run(MC, says('VLAN_MANU_TAG_VID'), { meanwhile: () => EDITS.set('VLAN_MANU_TAG_VID', '40') });
  ok(asked.length === 1 && SURE.test(asked[0]) && /VLAN 20\./.test(asked[0]), 'waiting VLAN: a VLAN ID typed while the stick answers does not hide the one that waits');
  {
    let off, second;
    await run(MC, says(''), { meanwhile: () => {
      during = null;
      EDITS.set('OMCI_MCAST_VID', '2105');
      doc.dispatchEvent(new Event('edits-changed'));
      off = doc.querySelector('#save').disabled && doc.querySelector('#discard').disabled;
      second = save();
    } });
    await second;
    ok(off && sent.join() === WENT, 'waiting VLAN: a field changed while the stick answers leaves Save and Discard off, and a second save writes nothing: ' + sent.join());
    ok(store.OMCI_MCAST_VID === '2104' && EDITS.get('OMCI_MCAST_VID') === '2105' && !doc.querySelector('#save').disabled && !doc.querySelector('#discard').disabled,
       'waiting VLAN: what was typed meanwhile is still a change to save, and both are on again');
  }
  await run({ VLAN_MANU_TAG_VID: '30' }, new TypeError('Failed to fetch'));
  ok(asked.length === 1 && !MAYBE.test(asked[0]), 'waiting VLAN: not added to a question that is asked anyway');

  out.textContent = '';
  EDITS.clear();
  [globalThis.confirm, globalThis.fetch, S.SETTINGS, S.VALUES, S.FW] = keep;
  renderAll();
}

/* --- Reset, through its button: the Apply now it points to comes with it --- */
{
  const keep = [globalThis.confirm, globalThis.fetch, S.SETTINGS, S.VALUES, globalThis.URL.createObjectURL, doc.createElement];
  const out = doc.querySelector('#reset-out');
  const posts = [];
  globalThis.confirm = () => true;
  if (!globalThis.URL.createObjectURL) globalThis.URL.createObjectURL = () => 'blob:x';
  doc.createElement = (t) => { const e = keep[5](t); if (t === 'a') e.click = () => {}; return e; };
  globalThis.fetch = async (path, opts) => {
    if (path === '/api/backup') return { ok: true, status: 200, arrayBuffer: async () => new TextEncoder().encode('<Value Name="LOID" Value="x"/>').buffer };
    if (opts && opts.method === 'POST') { posts.push([path, String(opts.body)]); return { ok: true, status: 200, json: async () => ({ ok: true }) }; }
    if (String(path).startsWith('/api/values')) return { ok: true, status: 200, json: async () => ({ ...keep[3] }) };
    return keep[1](path, opts);
  };
  const buttons = (n) => (n.tagName === 'button' ? [textOf(n)] : (n.children || []).flatMap(buttons));
  const applies = () => buttons(out).filter((t) => /^Apply now/.test(t)).length;
  await doc.querySelector('#reset-go').onclick();
  ok(posts.length === 1 && posts[0][0] === '/api/reset' && /take effect when OMCI is applied/.test(out.textContent) && applies() === 1,
     'reset: on an image that says what reads each key, the Apply now button comes with the answer');
  /* The class of the button follows what the reset changed. */
  S.SETTINGS = Object.fromEntries(SETT.map((x) => [x.name, x]));
  const cost = async (before) => {
    S.VALUES = { ...keep[3], ...before };
    await doc.querySelector('#reset-go').onclick();
    posts.length = 0;
    const find = (n) => (n.tagName === 'button' && /^Apply now/.test(textOf(n)) ? [n] : (n.children || []).flatMap(find));
    await find(out)[0].onclick();
    return posts.map(([, b]) => b).join();
  };
  await doc.querySelector('#reset-go').onclick();
  ok(/If a VLAN change waits too, it is applied at once: /.test(out.textContent), 'reset: the live Apply now says that it takes a waiting VLAN change along');
  ok(await cost({}) === 'what=omci-live', 'reset: nothing omcid reads has changed: the live apply, no outage announced');
  ok(await cost({ LOID: 'myloid' }) === 'what=omci', 'reset: a LOID that was emptied: the full apply');
  ok(await cost({ OMCI_CUSTOM_ME: String(Number(keep[3].OMCI_CUSTOM_ME || 0) ^ 64) }) === 'what=omci', 'reset: bit 64 of OMCI_CUSTOM_ME cleared: the full apply');
  /* What is not known is not said: the values that cannot be read back, and an
     answer that never came. */
  const stub = globalThis.fetch;
  const failing = (what) => async (path, opts) => {
    if (String(path).startsWith(what)) throw new TypeError('Failed to fetch');
    return stub(path, opts);
  };
  globalThis.fetch = failing('/api/values');
  await doc.querySelector('#reset-go').onclick();
  ok(/^Written/m.test(out.children.map(textOf).join('\n')) && !/Nothing was reset/.test(out.textContent) && applies() === 1
     && /first use any Apply now/.test(out.textContent),
     'reset: done, but the values cannot be read back: still Apply now, and not "Nothing was reset"');
  globalThis.fetch = failing('/api/reset');
  await doc.querySelector('#reset-go').onclick();
  ok(/may have been done/.test(out.textContent) && !/Nothing was reset/.test(out.textContent), 'reset: no answer: it may have been done');
  globalThis.fetch = failing('/api/backup');
  await doc.querySelector('#reset-go').onclick();
  ok(/Nothing was reset/.test(out.textContent), 'reset: without a backup nothing was reset');
  globalThis.fetch = stub;
  S.SETTINGS = {};
  posts.length = 0;
  await doc.querySelector('#reset-go').onclick();
  ok(posts.length === 1 && applies() === 0, 'reset: not on an image that does not (the stock firmware)');
  [globalThis.confirm, globalThis.fetch, S.SETTINGS, S.VALUES, globalThis.URL.createObjectURL, doc.createElement] = keep;
  out.textContent = '';
}

/* --- the diagnostics bundle: a counter, paused polls, a clear failure ------ */
{
  const { downloadBundle, renderTools, reportUrl, BUNDLE_WAIT_MS, BUNDLE_SSH, BUNDLE_DOC, BUNDLE_FILE, BUNDLE_CLOSE_MS } = await import(join(root, 'web', 'tools.js'));
  const { markFresh, markFailed, checkStale, holdLive, STALE_MS } = await import(join(root, 'web', 'status.js'));
  const { refresh } = await import(join(root, 'web', 'app.js'));
  const btn = doc.querySelector('#diag-go');
  const out = doc.querySelector('#diag-out');
  const reload = doc.querySelector('#log-reload');
  const rootData = doc.documentElement.dataset;
  const keepFetch = globalThis.fetch;
  const keepReboot = S.REBOOTING;
  S.REBOOTING = false;

  /* The dialog, with the two methods of a real one and a log of who got the focus. */
  const dlg = doc.querySelector('#diag-dialog');
  const dTitle = doc.querySelector('#diag-title');
  const dBar = doc.querySelector('#diag-bar');
  const dClock = doc.querySelector('#diag-clock');
  const dBody = doc.querySelector('#diag-body');
  const dMask = doc.querySelector('#diag-mask');
  const dClose = doc.querySelector('#diag-close');
  const dActs = doc.querySelector('#diag-acts');
  const focused = [];
  let shown = 0;
  dlg.open = false;
  dlg.showModal = () => { dlg.open = true; shown++; };
  dlg.close = () => { dlg.open = false; };
  btn.focus = () => focused.push('button');
  dTitle.focus = () => focused.push('title');
  dClose.focus = () => focused.push('close');
  const dtext = () => [dTitle, dClock, dBody, dMask].map(textOf).join(' | ');
  const laters = [];
  const unlaters = [];

  /* One build, with the clock and the timer under the test: `end` answers it. */
  const build = (done) => {
    let clock = 0;
    let tick = null;
    let stopped = 0;
    let gate;
    const pending = new Promise((r) => { gate = r; });
    const saved = [];
    const run = downloadBundle({
      fetchFn: async (path) => { calls.push(path); return pending; },
      now: () => clock,
      every: (f) => { tick = f; return 7; },
      stop: (h) => { if (h === 7) stopped++; },
      save: (b, n) => saved.push([b.size, n]),
      later: (f, ms) => { laters.push([f, ms]); return laters.length; },
      unlater: (h) => unlaters.push(h),
    });
    return { run, saved, end: gate, at: (ms) => { clock = ms; tick(); }, stopped: () => stopped };
  };
  const calls = [];
  const text = () => textOf(out);

  /* A good bundle: the page says how long it takes, counts, saves, and lets go. */
  rootData.stale = undefined; delete rootData.stale;
  const g = build();
  ok(S.BUNDLING === true && btn.disabled === true && reload.disabled === true,
     'bundle: while it builds the button is off, the polls are paused and the log refresh is off');
  ok(dlg.open === true && shown === 1 && focused.at(-1) === 'title',
     'bundle: clicking opens the dialog as a modal, and the focus moves into it');
  ok(/Building the diagnostics bundle/.test(dtext()) && /logs, the line and OMCI state, and the settings with passwords removed/.test(dtext())
     && /usually takes under a minute, and up to about 3 minutes on a busy stick/.test(dtext())
     && /pauses its live updates/.test(dtext()) && /does not answer other requests/.test(dtext())
     && /Elapsed: 0 s/.test(dtext()) && dBar.hidden === false && dClose.hidden === true && dActs.hidden === true,
     'bundle: the dialog says what it builds, how long it takes, that the page pauses, and shows the counter and the activity bar');
  ok(/LOID are masked/.test(textOf(dMask)) && dMask.children.at(-1).href === BUNDLE_DOC
     && dMask.children.at(-1).rel === 'noopener' && BUNDLE_DOC === 'https://github.com/AndreZiviani/odi-oss/blob/main/docs/DIAGNOSTICS.md',
     'bundle: the dialog says what is masked and links the docs page');
  markFresh(1e9);
  markFailed(1e9 + 500);
  ok(!rootData.stale, 'bundle: starting a build holds the stale marker, so a missed poll during it is not an outage');
  g.at(23400);
  ok(/Elapsed: 23 s/.test(textOf(dClock)), 'bundle: an elapsed-seconds counter runs in the dialog');
  const pageHtml = readFileSync(join(root, 'web', 'index.html'), 'utf8');
  ok(/id="diag-clock" aria-hidden="true"/.test(pageHtml) && /id="diag-bar" class="progress" aria-hidden="true"/.test(pageHtml),
     'bundle: the counter and the bar are not read out each second');
  let prevented = false;
  dlg.oncancel({ preventDefault: () => { prevented = true; } });
  ok(prevented === true && dlg.open === true, 'bundle: Escape does not dismiss the dialog while it builds');
  dlg.open = false;
  dlg.onclose();
  ok(dlg.open === true && shown === 2, 'bundle: a close that gets through while it builds reopens the dialog');
  ok((await downloadBundle({ fetchFn: async () => { calls.push('second'); return {}; } })) === undefined && !calls.includes('second'),
     'bundle: a second click while one is building asks for nothing');
  g.end({ ok: true, status: 200, blob: async () => ({ size: 2048 }) });
  await g.run;
  ok(g.saved.length === 1 && g.saved[0][0] === 2048 && g.saved[0][1] === 'odi-diag.tar.gz' && BUNDLE_FILE === 'odi-diag.tar.gz'
     && /ready \(2 KB, built in \d+ s\)/.test(text()) && /download has started/.test(text())
     && S.BUNDLING === false && btn.disabled === false && reload.disabled === false && g.stopped() === 1,
     'bundle: on success the file is saved as odi-diag.tar.gz and the page is released');
  ok(dlg.open === true && /is ready/.test(textOf(dTitle)) && /ready \(2 KB, built in \d+ s\)/.test(textOf(dBody))
     && textOf(dBody).includes('odi-diag.tar.gz') && dBar.hidden === true && dClock.hidden === true
     && dClose.hidden === false && dActs.hidden === false && focused.at(-1) === 'close',
     'bundle: on success the dialog names the file, stops the bar and offers Close, with the focus on it');
  ok(laters.at(-1)[1] === BUNDLE_CLOSE_MS && BUNDLE_CLOSE_MS >= 5000, 'bundle: a good bundle closes the dialog by itself after a moment');
  /* The bug report: offered in both places, only after a good bundle. */
  {
    const aOf = (n) => (n.tagName === 'a' ? [n] : (n.children || []).flatMap(aOf));
    const a = aOf(out)[0];
    ok(aOf(out).length === 1 && aOf(dBody).length === 1 && aOf(dBody)[0].href === a.href
       && a.target === '_blank' && a.rel === 'noreferrer noopener' && textOf(a) === 'Open a bug report on GitHub',
       'report: a good bundle offers the form, in a new tab that learns nothing of this page');
    ok(/Nothing is posted until you send it there/.test(text()) && /Drag odi-diag\.tar\.gz into it yourself/.test(text()), 'report: it says that nothing is sent and that the bundle is attached by hand');
    const LC = await import(join(root, 'web', 'linkcheck.js'));
    const { renderLinkCheck } = await import(join(root, 'web', 'status.js'));
    const facts = { state: 'O5', los: false, rx: -23.4, onuId: 77, alloc: 3, stalled: true, gem: 6, traffic: { in: 1, out: 1 }, idle: 0, way: 'both',
      omci: { state: 'O5', mibSync: 184, resets: null } };
    const q = (u) => Object.fromEntries(new URL(u).searchParams);
    const u = reportUrl({ image: 'v1.24.0', confd: 'v1.28.0' }, LC.linkCheck({ ...facts, way: 'unanswered' }));
    ok(new URL(u).origin + new URL(u).pathname === 'https://github.com/AndreZiviani/odi-oss/issues/new'
       && Object.keys(q(u)).join() === 'template,version,what' && q(u).template === 'bug.yml' && q(u).version === 'v1.24.0',
       'report: only the fields of the form this page can fill');
    ok(q(u).what === '\n\nFrom the web page of the stick:\n- Web UI: v1.28.0\n- ONU state: O5\n- Link check: Light ok, Registered ok, '
       + 'OMCI with the OLT ok, Services set up ok, Traffic failed\n- Finding: The line is up, but your router gets almost no answers. Your router sends, but for some minutes next to nothing has come back to it from the fibre.',
       'report: the versions, the state and the finding, and room above them for what happened');
    const v = (image) => q(reportUrl({ image }, null)).version;
    ok(v('v1.21.0-beta.7') === 'v1.21.0-beta.7' && v('odi-oss-261227') === 'odi-oss-261227' && v('odi-oss-261227-nogit') === 'odi-oss-261227 (own build)'
       && v('v1.24.0-somebody') === 'v1.24.0 (own build)' && v('somebody') === 'own build' && v(undefined) === undefined,
       'report: the name given to a local build stays out');
    ok(Object.keys(q(reportUrl({}, null))).join() === 'template', 'report: with nothing known the form opens empty');
    /* Every finding, with telling values in each fact. */
    const keep = [S.VALUES, S.FW];
    const secret = { onuId: 77, alloc: 91, rx: -20.7 };
    const cases = [{}, { rx: -28.7 }, { los: true }, { state: 'O7', o7Held: true }, { noGrants: true }, { state: 'O4' }, { state: 'O3', ranged: true }, { state: 'O3', ranged: false },
      { state: 'O3', settled: true, identity: false, drops: { n: 3, ms: 150, loop: true } }, { state: 'O3', settled: true, drops: { n: 3, ms: 9000, loop: true } }, { gem: 0 },
      { gem: 0, omci: { mibSync: 0, resets: { olt: 91, recent: 0, windowS: 600 }, asks: { unknown: 91, refused: 77 } } },
      { omci: { mibSync: 0, resets: { olt: 91, recent: 91, windowS: 600, loop: true } } }, { way: 'unanswered' }, { way: 'unanswered', refused: 91 },
      { dead: { why: 'port', veip: true, to: [0x601], have: [0x101] } }, { dead: { why: 'priority', pri: 5 } }];
    const urls = cases.map((c) => reportUrl({ image: 'v1.24.0-beta.10', confd: 'v1.28.0-beta.10' }, LC.linkCheck({ ...facts, ...secret, ...c })));
    ok(urls.every((x) => x.length < 1500) && new Set(urls).size === cases.length, 'report: each finding makes its own address, and none is long');
    ok(urls.every((x) => !/77|91|\.7|0x0/.test(q(x).what)), 'report: the ids and figures of the evidence stay out');
    S.VALUES = { GPON_SN: 'TEST01234567', LOID: 'loid-secret', GPON_PLOAM_PASSWD: 'pw-secret', ELAN_MAC_ADDR: '020304050607', LAN_IP_ADDR: '192.0.2.77' };
    S.FW = { build: { image: 'v1.24.0', confd: 'v1.28.0' }, env: { sw_version0: 'x-secret' } };
    renderLinkCheck(LC.linkCheck({ ...facts, gem: 0 }));
    const b = build();
    b.end({ ok: true, status: 200, blob: async () => ({ size: 1024 }) });
    await b.run;
    const got = decodeURIComponent(aOf(out)[0].href);
    ok(/version=v1\.24\.0&/.test(got) && /has\+not\+set\+up\+any\+service/.test(got) && !/TEST0|secret|0203|192\.0/.test(got), 'report: the page passes its versions and last link check, and no setting');
    const n = unlaters.length;
    aOf(dBody)[0].onfocus();
    ok(unlaters.length === n + 1, 'report: at the link, the dialog does not close by itself');
    dClose.onclick();
    [S.VALUES, S.FW] = keep;
    renderLinkCheck(null);
    /* The state the checks after this one expect: a good bundle just made. */
    dlg.open = false;
    const again = build();
    again.end({ ok: true, status: 200, blob: async () => ({ size: 2048 }) });
    await again.run;
  }
  const focusN = focused.length;
  laters.at(-1)[0]();
  ok(dlg.open === false && focused.length === focusN + 1 && focused.at(-1) === 'button' && dlg.oncancel === null && dlg.onclose === null,
     'bundle: when it closes, the focus goes back to the button and the handlers are gone');

  /* Close, and the link read for longer than the timer. */
  let g2 = build();
  g2.end({ ok: true, status: 200, blob: async () => ({ size: 1024 }) });
  await g2.run;
  const nl = unlaters.length;
  dMask.children.at(-1).onfocus();
  ok(unlaters.length === nl + 1, 'bundle: reading the docs link cancels the timed close');
  dClose.onclick();
  ok(dlg.open === false && focused.at(-1) === 'button' && /ready \(1 KB/.test(text()),
     'bundle: Close closes the dialog, returns the focus to the button, and the answer stays on the page');
  g2 = build();
  g2.end({ ok: true, status: 200, blob: async () => ({ size: 1024 }) });
  await g2.run;
  prevented = false;
  dlg.oncancel({ preventDefault: () => { prevented = true; } });
  ok(prevented === false, 'bundle: once the answer is in, Escape closes the dialog as in any other');
  dClose.onclick();

  /* Failures: what happened, and what to do. */
  const fails = async (res, throws) => {
    const b = build();
    if (throws) b.end(Promise.reject(throws)); else b.end(res);
    await b.run;
    return { t: text(), d: dtext(), open: dlg.open, timers: laters.length, saved: b.saved.length, free: S.BUNDLING === false && btn.disabled === false };
  };
  let f = await fails({ ok: false, status: 500, json: async () => ({ ok: false, error: 'diag-bundle.sh did not finish in time', output: 'step 14 of 20' }) });
  ok(/could not be made: diag-bundle\.sh did not finish in time/.test(f.t) && /step 14 of 20/.test(f.t)
     && f.t.includes(BUNDLE_SSH) && /\/etc\/scripts\/diag-bundle\.sh/.test(f.t) && /\/tmp\/odi-diag\.tar\.gz/.test(f.t)
     && f.saved === 0 && f.free, 'bundle: a 500 says why, shows the script output and the ssh way, saves nothing');
  const lat = laters.length;
  ok(f.open === true && /could not be made/.test(f.d) && /did not finish in time/.test(f.d) && /step 14 of 20/.test(f.d)
     && f.d.includes(BUNDLE_SSH) && dClose.hidden === false && dBar.hidden === true && focused.at(-1) === 'close' && f.timers === lat,
     'bundle: a failure stays in the dialog with the reason, the output and the ssh way, with Close and no timer');
  dClose.onclick();
  ok(dlg.open === false && focused.at(-1) === 'button', 'bundle: closing a failure returns the focus to the button');
  f = await fails({ ok: false, status: 501, json: async () => ({ ok: false, error: 'this image has no /etc/scripts/diag-bundle.sh' }) });
  ok(/could not be made: this image has no/.test(f.t) && !f.t.includes(BUNDLE_SSH) && f.free,
     'bundle: an image without the script says so and offers no ssh route that cannot work');
  ok(f.open === true && /this image has no/.test(f.d) && !f.d.includes(BUNDLE_SSH), 'bundle: a 501 in the dialog is just the reason');
  dClose.onclick();
  f = await fails(null, new TypeError('Failed to fetch'));
  ok(/did not answer \(Failed to fetch\)/.test(f.t) && f.t.includes(BUNDLE_SSH) && f.free,
     'bundle: no answer at all is reported, with the ssh way');
  f = await fails({ ok: true, status: 200, blob: async () => ({ size: 0 }) });
  ok(/came back empty/.test(f.t) && f.saved === 0 && f.free, 'bundle: an empty file is a failure, not a download');
  const ab = new Error('aborted'); ab.name = 'AbortError';
  f = await fails(null, ab);
  ok(new RegExp(`did not answer in ${BUNDLE_WAIT_MS / 1000} s`).test(f.t), 'bundle: giving up after the wait names it');

  /* A step of the setup that throws must not leave the polls paused for good. */
  let threw = false;
  try {
    await downloadBundle({ fetchFn: async () => ({}), now: () => 0, every: () => { throw new Error('no timer'); }, stop: () => {}, save: () => {} });
  } catch (e) { threw = true; }
  ok(threw && S.BUNDLING === false && btn.disabled === false && reload.disabled === false && dlg.open === false,
     'bundle: an exception while the build is being set up still clears S.BUNDLING, frees the button and closes the dialog');

  /* The polls: paused while it builds, and a missed answer is not an outage. */
  const T = 5e10;
  markFresh(T);
  holdLive(true, T + 1000);
  markFailed(T + 2000);
  ok(!rootData.stale && !checkStale(T + 4 * 60000), 'live: while a bundle builds, a failed poll and the age of the figures mark nothing');
  holdLive(false, T + 4 * 60000);
  ok(!checkStale(T + 4 * 60000 + 5000) && !rootData.stale,
     'live: after it the held minutes do not count, so the figures are not grey');
  ok(checkStale(T + 4 * 60000 + STALE_MS + 1000) && rootData.stale === '1',
     'live: and a stick that then really stops answering is still marked');
  markFresh(T + 5e5);
  markFailed(T + 5e5 + 1000);
  holdLive(true, T + 5e5 + 2000);
  ok(checkStale(T + 5e5 + 3000) && rootData.stale === '1', 'live: an outage that began before the build stays shown during it');
  holdLive(false, T + 5e5 + 90000);
  ok(rootData.stale === '1', 'live: and after it');
  markFresh(T + 6e5);
  /* A poll that was out when the build began and is answered during it. */
  holdLive(true, T + 6e5 + 1000);
  markFresh(T + 6e5 + 2000);
  holdLive(false, T + 6e5 + 100000);
  ok(checkStale(T + 6e5 + 100000 + STALE_MS + 1000) && rootData.stale === '1',
     'live: an answer that landed during the build is not moved into the future, so a later outage is still found in time');
  markFresh(T + 7e5);

  /* app.js: no tick asks the stick while it builds, and a poll caught in the
     middle fails quietly. The control run, without the flag, does ask and does
     mark the outage, so the checks above are not true of everything. */
  const err = doc.querySelector('#err');
  let asked = 0;
  globalThis.fetch = async (path) => { asked++; throw new Error('Failed to fetch ' + path); };
  S.BUNDLING = true;
  await refresh();
  ok(asked === 0, 'live: the status poll sends nothing while the bundle builds');
  S.BUNDLING = false;
  err.hidden = true;
  markFresh(performance.now());
  await refresh();
  ok(asked === 1 && err.hidden === false && rootData.stale === '1',
     'live: the same poll without a build asks, fails loudly and marks the outage');
  /* The real path: the poll that works again takes its own error off. */
  globalThis.fetch = keepFetch;
  await refresh();
  ok(err.hidden === true && !rootData.stale, 'live: and the next good poll takes the red box off again');
  /* /api/firmware fails, then a poll fails, then a poll works: the firmware
     was not read again, so its error is still there. Reading it takes it off. */
  {
    const { renderFirmware } = await import(join(root, 'web', 'firmware.js'));
    const keepFW3 = S.FW;
    const down = async (path) => { throw new Error('Failed to fetch ' + path); };
    globalThis.fetch = down;
    await renderFirmware();
    await refresh();
    ok(/api\/status/.test(err.textContent), 'live: the poll that fails after the firmware read shows its error');
    globalThis.fetch = keepFetch;
    await refresh();
    ok(err.hidden === false && /api\/firmware/.test(err.textContent), 'live: a good poll leaves the error of the firmware read: ' + err.textContent);
    await renderFirmware();
    ok(err.hidden === true, 'live: a firmware read that works takes it off');
    S.FW = keepFW3;
  }
  markFresh(performance.now());
  err.hidden = true;
  let fall;
  globalThis.fetch = async () => new Promise((_, rej) => { fall = rej; });
  const inflight = refresh();
  S.BUNDLING = true;
  holdLive(true, performance.now());
  fall(new Error('aborted'));
  await inflight;
  ok(err.hidden === true && !rootData.stale, 'live: a poll that was already out when the build began fails without the red box or the outage bar');
  S.BUNDLING = false;
  holdLive(false, performance.now());

  /* The log pane keeps its lines while the bundle builds. */
  const pane = doc.querySelector('#log-out');
  pane.textContent = 'old kernel lines';
  globalThis.fetch = async () => { throw new Error('busy'); };
  S.BUNDLING = true;
  renderTools();
  await new Promise((r) => setTimeout(r, 5));
  ok(pane.textContent === 'old kernel lines' && typeof btn.onclick === 'function',
     'live: the kernel log pane is not emptied while the bundle builds, and the button is wired');
  S.BUNDLING = false;

  /* The page and the daemon agree. */
  const html = readFileSync(join(root, 'web', 'index.html'), 'utf8');
  const confd = readFileSync(join(root, 'src', 'confd.h'), 'utf8');
  const bound = Number((/#define DIAG_BUNDLE_TIMEOUT_MS (\d+)/.exec(confd) || [])[1]);
  ok(bound >= 110000, 'bundle: confd gives the script at least its 110 s worst case (the old 60 s cut off a 65 s run)');
  const term = Number((/#define DIAG_BUNDLE_TERM_MS (\d+)/.exec(confd) || [])[1]);
  /* The bound, the time to clean up, and about a second for the kill. */
  ok(BUNDLE_WAIT_MS > bound + term + 1000, 'bundle: the page waits longer than confd does, so confd answers first');
  /* A stock-based image flashes in the foreground, about 80 s, and the bound
     is on the whole run: at least twice that. */
  const fwu = Number((/#define FWU_TIMEOUT_MS +(\d+)/.exec(confd) || [])[1]);
  ok(fwu >= 160000, 'firmware: confd gives the flash starter at least twice the 80 s of a foreground flash');
  ok(/id="diag-go"/.test(html) && /id="diag-out"/.test(html) && !/href="\/api\/diag"/.test(html)
     && !/Takes a few seconds/.test(html) && /under a minute/.test(html)
     && /<dialog id="diag-dialog" aria-labelledby="diag-title" aria-describedby="diag-body">/.test(html)
     && /id="diag-body" role="status"/.test(html) && /id="diag-title" tabindex="-1"/.test(html)
     && /id="diag-close"/.test(html) && /#diag-dialog::backdrop/.test(readFileSync(join(root, 'web', 'style.css'), 'utf8'))
     && /prefers-reduced-motion: reduce\) \{ #diag-bar \{ display: none/.test(readFileSync(join(root, 'web', 'style.css'), 'utf8')),
     'bundle: the page has the button and no bare download link, and the help no longer says a few seconds');

  globalThis.fetch = keepFetch;
  S.REBOOTING = keepReboot;
}

/* --- identity snapshot: keep the current values ---------------------------- */
{
  const html = readFileSync(join(root, 'web', 'index.html'), 'utf8');
  const app = readFileSync(join(root, 'web', 'app.js'), 'utf8');
  ok(/id="identity-keep-confirm"/.test(html) && /id="identity-keep-go" type="button" disabled/.test(html),
     'identity snapshot: keep action has its own tick box and a button that starts disabled');
  ok(/first boot of this image/.test(html) && /keep the current values instead of restoring/.test(html),
     'identity snapshot: the panel says what the snapshot is');
  ok(/body: '_confirm=identity&action=keep'/.test(app)
     && /\$\('#identity-keep-go'\)\.onclick = keepIdentitySnapshot/.test(app),
     'identity snapshot: keep posts only the fixed body');
  ok(/async function keepIdentitySnapshot[\s\S]*await renderIdentitySnapshot\(\)/.test(app),
     'identity snapshot: keep re-renders the rows afterwards');
}

/* --- identity snapshot: the table ------------------------------------------ */
{
  const { snapshotTaken, snapshotRows } = await import(join(root, 'web', 'snapshot.js'));
  const { S } = await import(join(root, 'web', 'state.js'));
  const keep = S.META;
  S.META = { GPON_SN: { label: 'Serial number' }, LOID: { label: 'LOID' } };
  const row = (key, captured, current) => ({ key, captured, current });
  const read = (...keys) => {
    const [said, table] = snapshotRows(keys);
    return { said: textOf(said), warn: said.className.includes('warn'),
             rows: table.children.at(-1).children.map((tr) => tr.children.map(textOf).join(' ')) };
  };
  const same = read(row('GPON_SN', 'present', 'same'), row('MAC_KEY', 'absent', 'absent'));
  ok(same.said === 'Nothing has changed since the capture.' && !same.warn, 'identity snapshot: says that nothing changed: ' + same.said);
  ok(same.rows.join('|') === 'Serial numberGPON_SN Same|MAC_KEY Not set',
     'identity snapshot: a row has the name, the key once, and its state: ' + same.rows.join('|'));
  const one = read(row('GPON_SN', 'present', 'different'), row('LOID', 'present', 'same'));
  ok(one.said === 'Changed since the capture: Serial number.' && one.warn && /Changed$/.test(one.rows[0]),
     'identity snapshot: names what changed: ' + one.said);
  const all = read(row('GPON_SN', 'present', 'absent'), row('LOID', 'absent', 'present'), row('MAC_KEY', 'present', 'different'));
  ok(all.said === 'Changed since the capture: Serial number, LOID and MAC_KEY.'
     && /Removed$/.test(all.rows[0]) && /Added since$/.test(all.rows[1]),
     'identity snapshot: one that is gone and one that is new count as changed: ' + all.said + ' ' + all.rows.join('|'));
  ok(/later$/.test(read(row('LOID', 'present', 'later')).rows[0]) && read(row('LOID', 'present', 'later')).warn,
     'identity snapshot: a state this page does not know is shown as it is, never as Same');
  ok(snapshotTaken({ image: 'unknown', taken: 'unknown' }) === ''
     && snapshotTaken({ image: 'v1.24.0', taken: 'unknown' }) === 'Captured by image v1.24.0.'
     && snapshotTaken({ image: 'unknown', taken: '2026-12-28T10:20:30Z' }) === 'Captured on 2026-12-28 10:20 UTC.'
     && snapshotTaken({ image: 'v1.24.0', taken: '2026-12-28T10:20:30Z' }) === 'Captured on 2026-12-28 10:20 UTC by image v1.24.0.',
     'identity snapshot: the image and the time are said only when known');
  ok(/an empty one too,[^<]*A setting the stick\s+did not hold at the capture is left as it is\./.test(readFileSync(join(root, 'web', 'index.html'), 'utf8')),
     'identity snapshot: says that restoring empties what was empty, and keeps only what was not held');
  const src = readFileSync(join(root, 'web', 'app.js'), 'utf8');
  ok(/Promise\.all\(\[get\('\/api\/identity-snapshot'[^\]]*\), META_READY\]\)/.test(src)
     && /S\.META\[m\.name\] = m;\n\s*metaLoaded\(\);/.test(src) && /catch \(e\) \{ metaLoaded\(\);/.test(src),
     'identity snapshot: the table waits for the names, on an address that names the view too');
  const th = snapshotRows([row('LOID', 'present', 'same')])[1].children.at(-1).children[0].children[0];
  ok(th.tagName.toUpperCase() === 'TH' && th.getAttribute('scope') === 'row', 'identity snapshot: the setting is the header of its row');
  S.META = keep;
}

/* --- identity snapshot: closed while nothing differs ------------------------ */
{
  const app = await import(join(root, 'web', 'app.js'));
  const { S } = await import(join(root, 'web', 'state.js'));
  const keepFetch = globalThis.fetch, had = globalThis.localStorage, keepMeta = S.META;
  S.META = { GPON_SN: { label: 'Serial number' } };
  const $ = (sel) => doc.querySelector(sel);
  const box = $('#identity-snapshot'), head = $('#identity-snapshot-head'), said = $('#identity-snapshot-sum');
  const out = $('#identity-restore-result');
  const row = (key, current) => ({ key, captured: 'present', current });
  let keys = [], available = true;
  globalThis.fetch = async (path, opts) => {
    if (opts && opts.method === 'POST') {
      if (/action=keep/.test(opts.body)) keys = keys.map((k) => row(k.key, 'same'));
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    }
    return { ok: true, status: 200, json: async () => ({ available, keys }) };
  };
  const store = new Map();
  globalThis.localStorage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)) };
  const show = async (...now) => {
    keys = now;
    box.open = undefined;
    await app.renderIdentitySnapshot();
    return [box.hidden ? 'hidden' : box.open ? 'open' : 'closed', textOf(said)].join(', ');
  };
  /* The browser flips a details after the click on its summary. */
  const click = () => { head.onclick(); box.open = !box.open; };
  const same = [row('GPON_SN', 'same'), row('LOID', 'same')];
  const one = [row('GPON_SN', 'different'), row('LOID', 'same')];
  const two = [row('GPON_SN', 'different'), row('LOID', 'absent')];
  const is = async (got, want, what) => { const g = await got; ok(g === want, `identity fold: ${what}: ${g}`); };

  out.textContent = '';
  await is(show(...same), 'closed, same as now', 'closed when every value is the same');
  await is(show(...one), 'open, 1 setting differs', 'open when one differs');
  await is(show(...two), 'open, 2 settings differ', 'open when two differ');
  await is(show(row('GPON_SN', 'later')), 'open, cannot compare', 'open on a state the page does not know');
  store.clear();
  await show(...one);
  click();
  await is(show(...one), 'closed, 1 setting differs', 'closed by the owner, it stays closed');
  await is(show(...two), 'open, 2 settings differ', 'a new difference opens it');
  click();
  await is(show(...two), 'closed, 2 settings differ', 'closed again, it stays closed');
  await is(show(...one), 'closed, 1 setting differs', 'a difference that went away does not open it');
  await is(show(...two), 'open, 2 settings differ', 'and one that came back is new again');
  await show(...same);
  click();
  await is(show(...same), 'open, same as now', 'opened by the owner, it stays open');
  click();
  await is(show(...same), 'closed, same as now', 'and closed again');

  /* A result is never left in a closed section. */
  store.clear();
  await show(...one);
  $('#identity-keep-confirm').checked = true;
  await $('#identity-keep-go').onclick();
  ok(box.open === true && !box.hidden && textOf(said) === 'same as now' && /now the snapshot/.test(textOf(out)),
     'identity fold: stays open on the answer of keep, though nothing differs now');
  click();
  ok(textOf(out) === '', 'identity fold: closing it puts the answer away');
  await show(...one);
  $('#identity-keep-confirm').checked = true;
  const going = $('#identity-keep-go').onclick();
  box.open = false;
  await going;
  ok(box.open === true, 'identity fold: an answer that arrives after it was closed opens it');
  const answers = globalThis.fetch;
  globalThis.fetch = async () => { box.open = false; throw new Error('no answer'); };
  for (const [what, id] of [['keep', 'keep'], ['restore', 'restore']]) {
    out.textContent = '';
    $(`#identity-${id}-confirm`).checked = true;
    await $(`#identity-${id}-go`).onclick();
    ok(box.open === true && /unknown/.test(textOf(out)), `identity fold: a ${what} without an answer says so in an open section`);
  }
  globalThis.fetch = answers;
  available = false;
  await is(show(...same), 'open, could not check', 'the answer stays in sight when the stick cannot be asked again');
  ok(textOf($('#identity-snapshot-rows')) === '', 'identity fold: and no old table with it');
  out.textContent = '';
  await is(show(...same), 'hidden, could not check', 'without an answer and without a snapshot there is no section');
  available = true;

  store.clear();
  store.set('confd-identity-fold', '{"open":');
  await is(show(...same), 'closed, same as now', 'a stored value that cannot be read is ignored');
  globalThis.localStorage = { getItem() { throw new Error('blocked'); }, setItem() { throw new Error('blocked'); } };
  await is(show(...one), 'open, 1 setting differs', 'works with storage blocked');
  click();
  ok(box.open === false, 'identity fold: and a click does not fail');

  /* A redraw leaves in sight, and open, what the owner has open. */
  box.open = undefined;
  await show(...same);
  click();
  const redraw = app.renderIdentitySnapshot();
  ok(box.hidden === false, 'identity fold: a redraw does not hide the section, which would drop the focus');
  await redraw;
  ok(box.open === true, 'identity fold: nor close it, also when nothing is stored');

  /* A save, or the end of a login trial, changes what is stored: the values
     are read again, and the section with them. */
  const { readValues } = await import(join(root, 'web', 'state.js'));
  const snap = globalThis.fetch, values = S.VALUES;
  let asked = 0;
  globalThis.fetch = async (path, opts) => {
    if (path === '/api/values') return { ok: true, status: 200, json: async () => ({}) };
    asked++;
    return snap(path, opts);
  };
  box.open = undefined;
  await show(...same);
  keys = one;
  await readValues();
  await new Promise((done) => setTimeout(done, 0));
  ok(textOf(said) === '1 setting differs' && box.open === true, `identity fold: follows a save: ${textOf(said)}`);
  box.hidden = true;
  asked = 0;
  await readValues();
  ok(asked === 0, 'identity fold: and asks for nothing where the section is not shown');
  globalThis.fetch = snap;
  S.VALUES = values;

  const html = readFileSync(join(root, 'web', 'index.html'), 'utf8');
  ok(/<details class="expert" id="identity-snapshot" hidden>\s*<summary id="identity-snapshot-head">First captured identity/.test(html),
     'identity fold: a details element that looks like Expert settings');
  const src = readFileSync(join(root, 'web', 'app.js'), 'utf8');
  ok(src.indexOf('\nlet SNAP_DIFFERS') > 0 && src.indexOf('\nlet SNAP_DIFFERS') < src.indexOf('\nroute();'),
     'identity fold: its state is declared before the first route(), which can draw the view');
  globalThis.fetch = keepFetch;
  if (had === undefined) delete globalThis.localStorage; else globalThis.localStorage = had;
  S.META = keepMeta;
}

/* --- the link check: what it reads while nothing goes out ------------------ */
{
  /* Only while nothing goes out, and the tables once for each MIB. */
  const app = await import(join(root, 'web', 'app.js'));
  const { S } = await import(join(root, 'web', 'state.js'));
  const keep = [globalThis.fetch, S.VALUES, Date.now, { ...app.LINK }];
  let asked = [], sync = 7, fail = '', clock = 1e9;
  const table = {
    47: '47 P 1\n    TPType   0b\n    TPPointer   0601\n47 P 2\n    TPType   03\n    TPPointer   1102\n2 rows\n',
    11: '11 E 257\n    AdminState   00\n1 row\n', 329: '0 rows\n', 130: '0 rows\n', 266: '0 rows\n' };
  Date.now = () => clock;
  globalThis.fetch = async (path) => {
    const q2 = /me=(\d+)/.exec(path);
    asked.push(q2 ? q2[1] : /cmd=(\w+)/.exec(path)[1]);
    const raw = q2 ? (q2[1] === '268' ? '268 GemPortCtp 1\n    PortID   0001\n1 row\n' : table[q2[1]])
      : /state/.test(path) ? `onu state  : O5\nmib sync   : ${sync}\n` : 'summary live=0 pending=0 dry_run=0 rebuild_pending=0 refused=0\n';
    return { ok: true, status: 200, json: async () => ({ ok: !(q2 && q2[1] === fail), raw }) };
  };
  const poll = async (T) => { asked = []; clock += 61000; app.LINK.T = T; await app.linkOmci({ onu_id: '1' }, { state: 'O5' }); return asked.join(' '); };
  const out = { held: { held: false }, way: { way: 'both' } }, stuck = { held: { held: true }, way: { way: 'in' } };
  S.VALUES = {};
  ok(await poll({ held: { held: false }, way: { way: 'unanswered' } }) === 'state 268 services', 'nothing goes out: a router that gets no answer costs the rules and no table');
  ok(await poll(out) === 'state 268' && app.LINK.dead === null, 'nothing goes out: a working line costs no extra read');
  fail = '11';
  ok(await poll(stuck) === 'state 268 services 47 11' && app.LINK.dead === null, 'nothing goes out: a table that does not answer stops the reads, and nothing is said');
  fail = '';
  const whole = table[11];
  table[11] = '';
  ok(await poll(stuck) === 'state 268 services 11' && app.LINK.dead === null, 'nothing goes out: an empty answer is not a table read');
  table[11] = whole;
  ok(await poll(stuck) === 'state 268 services 11 329' && app.LINK.dead.why === 'port', 'nothing goes out: the next minute goes on from there');
  ok(await poll(stuck) === 'state 268 services' && app.LINK.dead.why === 'port', 'nothing goes out: the tables are read once');
  sync = 8;
  ok(await poll(stuck) === 'state 268 services 47 11 329', 'nothing goes out: and again when the OLT changed the MIB');
  S.VALUES = { VLAN_CFG_TYPE: '1', VLAN_MANU_MODE: '1', VLAN_MANU_TAG_VID: '10', VLAN_MANU_TAG_PRI: '5' };
  ok(await poll(stuck) === 'state 268 services 130 266', 'nothing goes out: the priority tables only when the stick tags');
  ok(await poll(out) === 'state 268' && app.LINK.dead === null, 'nothing goes out: and it ends with the fault');
  asked = []; await app.linkOmci({ onu_id: '1' }, { state: 'O3' });
  ok(!asked.length && app.LINK.mib === null, 'nothing goes out: outside O5 nothing is read and the tables are dropped');
  /* The router line: one more read of the rules for each MIB and each apply. */
  {
    const { fetchOmci } = await import(join(root, 'web', 'omci.js'));
    const rules = (tail) => 'service id=1 state=live dir=3 kind=forward rule_gen=4 us_gem=9 ds_gem=9 tcont_me=1 outer_action=pass inner_action=pass '
      + 'wan_outer=? wan_inner=12 pon_outer=? pon_inner=12\nsummary live=1 pending=0 dry_run=0 refused=0 rebuild_pending=' + tail + '\n';
    const real = globalThis.fetch;
    let list = rules(0), good = true;
    globalThis.fetch = async (path) => {
      const r = await real(path);
      if (good === null && /cmd=services/.test(path)) throw new Error('no answer');
      return /cmd=services/.test(path) ? { ok: true, status: 200, json: async () => (good ? { ok: true, raw: list } : { ok: false, raw: 'omcid does not answer\n' }) } : r;
    };
    S.VALUES = {};
    Object.assign(app.LINK, { omci: null, say: { key: '', at: 0, read: 0, text: '' }, applies: 0 });
    const line = async (T = out) => { const a = await poll(T); const said = await app.linkRouter(); return asked.join(' ').slice(a.length).trim() + '|' + said; };
    ok(await line() === 'services|set VLAN 12.', 'router line: the first poll in O5 reads the rules');
    ok(await line() === '|set VLAN 12.' && await line() === '|set VLAN 12.', 'router line: and no later one does');
    sync = 9;
    ok(await line() === 'services|set VLAN 12.', 'router line: a changed MIB reads them once more');
    doc.dispatchEvent({ type: 'omci-ran' });
    asked = [];
    ok(await app.linkRouter() === '' && !asked.length, 'router line: after an apply it is gone until the next read');
    ok(await line() === 'services|set VLAN 12.', 'router line: which comes with the next poll of the state');
    sync = 10; good = false;
    ok(await line() === 'services|' && await line() === '|', 'router line: a read that fails leaves it out and is not repeated');
    sync = 11; good = true; list = rules(1);
    ok(await line() === 'services|', 'router line: rules omcid is about to replace are not shown');
    asked = [];
    ok(await app.linkRouter() === '' && !asked.length, 'router line: nor read again at once');
    list = rules(0);
    ok(await line() === 'services|set VLAN 12.', 'router line: but a minute later');
    sync = 12;
    ok(await line({ held: { held: false }, way: { way: 'unanswered' } }) === '|set VLAN 12.' && asked.filter((x) => x === 'services').length === 1,
       'router line: the read made for a router without an answer serves it too');
    sync = 13; good = null;
    ok(await line({ held: { held: false }, way: { way: 'unanswered' } }) === '|' && asked.filter((x) => x === 'services').length === 1,
       'router line: also when that read failed');
    good = true; sync = 14; doc.hidden = true;
    ok(await line() === '|', 'router line: nothing is read for a page nobody sees');
    doc.hidden = false;
    const held = globalThis.fetch;
    let go;
    globalThis.fetch = () => new Promise((r) => { go = () => r({ ok: true, status: 200, json: async () => ({ ok: true, raw: '' }) }); });
    const busy = fetchOmci({ cmd: 'services' });
    globalThis.fetch = held; asked = [];
    ok(await app.linkRouter() === '' && !asked.length, 'router line: nor while a view waits for a read of its own');
    go(); await busy;
    ok(await app.linkRouter() === 'set VLAN 12.' && asked.join() === 'services', 'router line: after it, it is');
    asked = [];
    ok(await app.linkRouter({ in_state_s: '500' }) === 'set VLAN 12.' && await app.linkRouter({ in_state_s: '2' }) === 'set VLAN 12.', 'router line: kept while the O5 it was read in lasts');
    list = rules(0).replace(/_inner=12/g, '_inner=14'); clock += 9000;
    ok(await app.linkRouter({ in_state_s: '8' }) === '' && !asked.length, 'router line: gone when the line went to O5 again since, also with the MIB as it was');
    await poll(out);
    ok(await app.linkRouter({ in_state_s: '69' }) === 'set VLAN 14.' && await app.linkRouter({ in_state_s: '69' }) === 'set VLAN 14.'
       && asked.join(' ') === 'state 268 services', 'router line: and read again once');
    app.LINK.omci = null;
    ok(await app.linkRouter() === '', 'router line: gone outside O5');
    globalThis.fetch = real;
  }
  [globalThis.fetch, S.VALUES, Date.now] = keep;
  Object.assign(app.LINK, keep[3]);
  ok(/dead: LINK\.dead/.test(readFileSync(join(root, 'web', 'app.js'), 'utf8')), 'nothing goes out: the status poll passes it on');
  {
    const src = readFileSync(join(root, 'web', 'app.js'), 'utf8');
    ok(/safe: safeModeNow\(\), trial: identityTrialPhase\(\) \}\)/.test(src), 'answer: the status poll passes safe mode and the login trial on');
    ok(/LINK\.at !== LINK\.say\.at && \(VIEW === 'status' \|\| VIEW === 'home'\) && !document\.hidden/.test(src), 'router line: the rules are read for the Status and Home views only');
    ok(/up = stage\('services'\) === 'ok';[\s\S]{0,200}renderRouterSay\(up \? say : ''/.test(src), 'router line: only once the services are set up');
    const { trackLink } = await import(join(root, 'web', 'linkcheck.js'));
    const { f } = trackLink(null, { facts: { state: 'O1' }, st: {}, ports: null, at: 1, safe: true, trial: 'watching' });
    ok(f.safe === true && f.trial === 'watching', 'answer: and the link check gets them');
  }
}

/* --- the first password, with the values lost right after it --------------- */
{
  const { applyAndRefresh } = await import(join(root, 'web', 'restore.js'));
  const keep = [globalThis.fetch, S.FW, S.VALUES];
  const box = doc.querySelector('#err'), out = doc.querySelector('#pw-out');
  let lost = true;
  S.FW = { switches: {}, defaultauth: true };
  S.VALUES = { ...S.VALUES, GPON_SN: '' };
  globalThis.fetch = async (path, opts) => {
    const ans = (j) => ({ ok: true, status: 200, json: async () => j });
    if (path === '/api/password') return ans({ ok: true });
    if (path === '/api/firmware') return ans({ switches: {}, defaultauth: false });
    if (path === '/api/values') { if (lost) throw new TypeError('Failed to fetch'); return ans({ ...keep[2] }); }
    return keep[0](path, opts);
  };
  for (const [id, v] of [['user', 'admin'], ['pass', 'secret12'], ['pass2', 'secret12'], ['cur', '']]) doc.querySelector('#pw-' + id).value = v;
  await doc.querySelector('#pw-save').onclick();
  /* #pw-out is on System, Access, which the page leaves when the gate lifts. */
  ok(S.FW.defaultauth === false && !box.hidden && /look empty here\. Reload the page/.test(textOf(box)),
     'first password: values that could not be read are said above every view: ' + textOf(box));
  lost = false;
  await applyAndRefresh([]);
  ok(!/look empty here/.test(textOf(box)), 'first password: and no longer once they were read, whatever read them');
  lost = true;
  for (const id of ['pass', 'pass2']) doc.querySelector('#pw-' + id).value = 'secret34';
  await doc.querySelector('#pw-save').onclick();
  ok(!/look empty here/.test(textOf(box)), 'a later password: the fields hold their values, so nothing is said about them');
  out.textContent = '';
  [globalThis.fetch, S.FW, S.VALUES] = keep;
  renderAll();
}

/* --- the ISP login as a trial ------------------------------------------- */
{
  const it = await import(join(root, 'web', 'identitytrial.js'));
  const { save } = await import(join(root, 'web', 'save.js'));
  const keep = [globalThis.confirm, globalThis.fetch, S.SETTINGS, S.VALUES, S.FW, globalThis.setTimeout, globalThis.localStorage, S.REBOOTING];
  const out = doc.querySelector('#saveout'), box = doc.querySelector('#idtrial');
  const btn = (n) => doc.querySelector('#idtrial-' + n);
  const band = () => (box.hidden ? '' : textOf(doc.querySelector('#idtrial-text')));
  const shown = () => ['keep', 'back', 'dismiss'].filter((n) => !btn(n).hidden).join();
  /* As identity-trial.sh status prints it: always the same keys. */
  const st = (o) => ({ phase: 'steady', trial_deadline: '', uptime: '900', seconds_left: '', outcome: '', reason: '', result: '',
    revert_result: '', keys: '', started: '', watcher: 'none', warning: '', trial_file: 'absent', light: 'yes', event_uptime: '', safe_mode_boot: '0', ...o });
  const run = (phase, o) => st({ phase, watcher: '321', keys: 'GPON_SN', started: '800', trial_file: 'present', ...o });
  const store = new Map();
  let now, sent = [], polls = [], asked = [], yes = true, answer = { ok: true, output: 'identity-trial: started\n' };
  let after = null;   /* the status once a POST was taken */
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, writable: true,
    value: { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v) } });
  S.SETTINGS = Object.fromEntries(SETT.map((x) => [x.name, x]));
  S.REBOOTING = false;
  S.FW = { switches: {} };
  const before = { ...S.VALUES, GPON_SN: 'ABCD00000001', GPON_PLOAM_PASSWD: '', LOID: '', LOID_OLD: '', NTP_SERVER: '' };
  let values = { ...before };
  S.VALUES = { ...before };
  globalThis.confirm = (t) => { asked.push(t); return yes; };
  globalThis.setTimeout = (f, ms) => { if (ms === 5000) polls.push(f); return 0; };
  globalThis.fetch = async (path, o = {}) => {
    const ans = (j, status = 200) => ({ ok: status < 400, status, json: async () => j });
    if (path === '/api/values') return ans({ ...values });
    if (path === '/api/config') {
      const kv = [...new URLSearchParams(o.body)].filter(([k]) => k !== '_confirm');
      sent.push('config ' + kv.map(([k, v]) => k + '=' + v).join(' '));
      values = { ...values, ...Object.fromEntries(kv) };
      return ans({ results: kv.map(([name, value]) => ({ name, ok: true, value })), needs: [...new Set(kv.map(([k]) => (S.SETTINGS[k] || {}).action))] });
    }
    if (path === '/api/apply') { sent.push('apply'); return ans({ ok: true, output: '' }); }
    if (String(path).startsWith('/api/identity-trial')) {
      if (o.method !== 'POST') { if (now === 404) return ans({}, 404); return ans(now instanceof Error ? { error: now.message } : now ? { supported: true, status: now } : { supported: false, status: {} }); }
      sent.push(path + ' ' + o.body);
      if (answer.ok && after) now = after;
      return ans(answer);
    }
    return keep[1](path, o);
  };
  doc.querySelector('#confirm').checked = true;
  const reset = () => { EDITS.clear(); out.textContent = ''; sent = []; asked = []; polls = []; values = { ...before }; S.VALUES = { ...before }; };
  const put = async (kv) => { for (const [k, v] of Object.entries(kv)) EDITS.set(k, v); await save(); };

  /* Images without it: as before. */
  for (const [what, v] of [['no script, or an older one', null], ['an older confd', 404], ['a safe-mode boot', st({ safe_mode_boot: '1' })],
                           ['a way back that failed', st({ phase: 'revert_failed', outcome: 'revert_failed' })]]) {
    reset(); now = v;
    await put({ GPON_SN: 'ABCD00000002' });
    ok(sent.join('|') === 'config GPON_SN=ABCD00000002' && !asked.length, `login trial: ${what}: the login is stored as before`);
  }
  reset(); now = st({}); S.SETTINGS = {};
  await put({ GPON_SN: 'ABCD00000002' });
  ok(sent.join('|') === 'config GPON_SN=ABCD00000002' && !asked.length, 'login trial: a stock-based image never asks for it');
  S.SETTINGS = Object.fromEntries(SETT.map((x) => [x.name, x]));

  /* In the dark a trial could only go back, so a stick set up before its fibre is plugged in stores it. */
  reset(); now = st({ light: 'no' });
  await put({ GPON_SN: 'ABCD00000002', NTP_SERVER: '192.0.2.1' });
  ok(sent[0] === 'config GPON_SN=ABCD00000002 NTP_SERVER=192.0.2.1' && !sent.some((x) => /identity-trial/.test(x)) && !asked.length
     && /no light from the OLT, so the ISP login cannot be tried/.test(textOf(out)), 'login trial: without light the login is stored with the rest, and the page says it was not tried: ' + sent);
  reset(); yes = false;
  await put({ GPON_SN: 'ABCD00000002', VLAN_CFG_TYPE: '1', VLAN_MANU_MODE: '1', VLAN_MANU_TAG_VID: '35' });
  ok(!sent.length && asked.length === 1 && /Not saved\./.test(textOf(out)) && !/is saved/.test(textOf(out)), 'login trial: nor does it call it saved when the VLAN question of the same save is answered no: ' + textOf(out));
  yes = true;

  /* No answer is not "no trial". */
  reset(); now = new Error('did not answer');
  await put({ GPON_SN: 'ABCD00000002' });
  ok(!sent.length && EDITS.has('GPON_SN') && /was not saved: the stick did not say/.test(textOf(out)), 'login trial: when the stick does not say whether it has one, nothing is stored');

  /* A save of the login alone. */
  reset(); now = st({}); yes = false;
  await put({ GPON_SN: 'ABCD00000002' });
  ok(!sent.length && EDITS.has('GPON_SN') && /Not saved/.test(textOf(out)) && /Interrupts internet/.test(asked[0])
     && /internet drops/.test(asked[0]) && /goes back by itself/.test(asked[0]) && /about 13 when there is no light/.test(asked[0]),
     'login trial: it asks first, with the drop, the way back and the 13 minutes without light');
  reset(); yes = true; now = st({}); after = run('applying', { seconds_left: '610', light: 'no', keys: 'GPON_SN,LOID' });
  await put({ GPON_SN: 'ABCD00000002', LOID: 'user@isp' });
  ok(sent.join('|') === '/api/identity-trial action=try&GPON_SN=ABCD00000002&LOID=user%40isp' && !EDITS.size,
     'login trial: a save of the login is a try, in the body, without the OLD keys, and stores nothing: ' + sent);
  ok(/new ONU serial number and LOID\. /.test(asked[0]), 'login trial: and the question names what is tried');
  ok(/^Trying the new ISP login\./.test(band()) && /by itself in about 13 minutes/.test(band()) && shown() === 'back' && !/user@isp|ABCD0/.test(band()),
     'login trial: the bar says it is trying, and how long it takes in the dark: ' + band());
  ok(polls.length === 1, 'login trial: and asks again in 5 s');

  /* Watching, the two buttons, and the poll that stops. */
  const tick = async () => { const f = polls.pop(); polls = []; await f(); };
  now = run('watching', { seconds_left: '421' });
  await tick();
  ok(/^The line came up with the new ISP login\./.test(band()) && /for 7 minutes more/.test(band()) && shown() === 'keep,back',
     'login trial: while the stick watches the line both buttons are there: ' + band());
  ok(it.identityTrialPhase() === 'watching', 'login trial: the headline of Status is told of it');
  after = null; answer = { ok: false, output: 'identity-trial: not now: the ONU is not in O5 with services\n' };
  await btn('keep').onclick();
  ok(sent.at(-1) === '/api/identity-trial action=keep' && /Not kept: not now: the ONU/.test(textOf(btn('out'))) && shown() === 'keep,back',
     'login trial: a keep the stick refuses says why, and can be pressed again');
  now = run('reverting', { reason: 'line_down' });
  await it.renderIdentityTrial();
  ok(/^Going back/.test(band()) && !textOf(btn('out')), 'login trial: and that answer goes with the words it was about: ' + textOf(btn('out')));
  now = run('watching', { seconds_left: '421' });
  await it.renderIdentityTrial();
  answer = { ok: true, output: '' };
  await btn('keep').onclick();
  ok(textOf(btn('out')) === '' && /^Storing/.test(band()) && shown() === '', 'login trial: one it takes says so until the stick gets there');
  now = st({ outcome: 'kept', keys: 'GPON_SN', started: '800', event_uptime: '1200' });
  values = { ...before, GPON_SN: 'ABCD00000002' };
  await tick();
  ok(/^The new ISP login is stored\./.test(band()) && shown() === 'dismiss' && !polls.length && S.VALUES.GPON_SN === 'ABCD00000002',
     'login trial: at the end the stored values are read again and nothing is polled');
  ok(it.identityTrialPhase() === '', 'login trial: and the headline of Status is free of it');
  btn('dismiss').onclick();
  await it.renderIdentityTrial();
  ok(box.hidden, 'login trial: a dismissed result stays away');
  now = { ...now, event_uptime: '1300' };
  await it.renderIdentityTrial();
  ok(!box.hidden, 'login trial: the next one shows');

  /* Another browser, or a reload: the status alone draws it. */
  now = run('applying', { seconds_left: '300' });
  await it.renderIdentityTrial();
  ok(/^Trying/.test(band()) && polls.length === 1, 'login trial: a page that finds one running shows and follows it');
  after = null;
  await btn('back').onclick();
  ok(sent.at(-1) === '/api/identity-trial action=revert' && /first ends the registration that runs, in 5 minutes at most/.test(band()) && shown() === '',
     'login trial: going back during the registration says that it waits for it');
  doc.hidden = true; polls = [];
  await it.renderIdentityTrial();
  ok(!polls.length, 'login trial: a hidden page does not ask');
  doc.hidden = false; sent = [];
  const reads = [];
  { const f = globalThis.fetch; globalThis.fetch = async (p, o) => { reads.push(p); return f(p, o); };
    for (const f2 of doc.on.visibilitychange) f2();
    await new Promise((r) => setImmediate(r));
    globalThis.fetch = f; }
  ok(reads.includes('/api/identity-trial'), 'login trial: and asks at once when it is seen again');

  /* Nothing writes the login over a running trial. */
  reset(); now = run('watching', { seconds_left: '100' });
  await put({ GPON_SN: 'ABCD00000003' });
  ok(!sent.length && EDITS.has('GPON_SN') && /a trial of one is not over/.test(textOf(out)), 'login trial: a save during one writes no login');

  /* Together with other changes: those first, the login stays an edit. */
  reset(); now = st({});
  await put({ GPON_SN: 'ABCD00000002', LOID: 'x', NTP_SERVER: 'pool.example' });
  ok(sent[0] === 'config NTP_SERVER=pool.example' && !sent.some((s) => /identity-trial|GPON_SN|LOID/.test(s)) && [...EDITS.keys()].join() === 'GPON_SN,LOID'
     && /Press Save again/.test(textOf(out)), 'login trial: other changes of the same save are stored first, and the login waits for the next Save: ' + sent);

  /* Refused by the stick, and held back. */
  reset(); now = st({}); after = null; answer = { ok: false, output: 'identity-trial: omcid still applies the last change\n' };
  await put({ GPON_SN: 'ABCD00000002' });
  ok(EDITS.has('GPON_SN') && /was not tried: omcid still applies/.test(textOf(out)), 'login trial: one the stick refuses stays in the field, with the reason');
  { const f = globalThis.fetch;
    globalThis.fetch = async (p, o = {}) => { if (o.method === 'POST' && p === '/api/identity-trial') throw new Error('no route'); return f(p, o); };
    reset(); now = st({});
    await put({ GPON_SN: 'ABCD00000002' });
    ok(EDITS.has('GPON_SN') && /did not say whether it tries/.test(textOf(out)), 'login trial: a try without an answer is not called refused');
    globalThis.fetch = f; }
  reset(); answer = { ok: true, output: '' }; now = st({}); after = run('applying', { seconds_left: '610' });
  await put({ GPON_SN: 'ABCD00000002' });
  now = st({ outcome: 'held', keys: 'GPON_SN', started: '800', event_uptime: '805' });
  await tick();
  ok(/was not tried/.test(band()) && EDITS.get('GPON_SN') === 'ABCD00000002', 'login trial: one held back is in the field again');
  await save();
  ok(sent.at(-1) === '/api/identity-trial action=try&confirm=1&GPON_SN=ABCD00000002' && /refused the last changes/.test(asked.at(-1)),
     'login trial: and saving it again confirms it');
  for (const [what, o, back] of [['refused by the OLT', { outcome: 'reverted', reason: 'refused' }, true], ['the store would not take', { outcome: 'store_failed' }, true],
                                 ['the owner took back', { outcome: 'reverted', reason: 'asked' }, false], ['that lost to one saved elsewhere', { outcome: 'reverted', reason: 'store_changed' }, false]]) {
    reset(); now = st({}); after = run('applying', { seconds_left: '610' });
    await put({ LOID: 'user@isp' });
    now = st({ keys: 'LOID', ...o });
    await tick();
    ok(EDITS.has('LOID') === back, `login trial: one ${what} is ${back ? 'in the field again' : 'not put back'}`);
  }

  /* Something typed while the stick is asked or tries: one save at a time. */
  { const f = globalThis.fetch;
    const off = [];
    let inside = false;
    reset(); now = st({}); after = run('applying', { seconds_left: '610' });
    globalThis.fetch = async (p, o = {}) => {
      if (String(p).startsWith('/api/identity-trial') && !inside) {
        inside = true;
        EDITS.set('NTP_SERVER', 'typed.example');
        doc.dispatchEvent(new Event('edits-changed'));
        off.push(doc.querySelector('#save').disabled && doc.querySelector('#discard').disabled);
        await save();
        inside = false;
      }
      return f(p, o);
    };
    await put({ GPON_SN: 'ABCD00000002' });
    globalThis.fetch = f;
    ok(off.length === 3 && off.every(Boolean) && sent.join('|') === '/api/identity-trial action=try&GPON_SN=ABCD00000002',
       'login trial: Save and Discard stay off until the try is answered, whatever is typed: ' + off + ' ' + sent);
    ok(!doc.querySelector('#save').disabled && EDITS.has('NTP_SERVER'), 'login trial: and come back after it');
    reset(); now = st({}); after = run('applying', { seconds_left: '610' });
    globalThis.fetch = async (p, o = {}) => { if (o.method === 'POST') EDITS.set('GPON_SN', 'ABCD00000009'); return f(p, o); };
    await put({ GPON_SN: 'ABCD00000002', LOID: 'x' });
    globalThis.fetch = f;
    ok([...EDITS].join() === 'GPON_SN,ABCD00000009', 'login trial: what was typed over a value while it was sent stays an edit: ' + [...EDITS]);
  }

  /* Refused, for a trial another browser started in between; and an answer that came too late. */
  reset(); now = st({}); answer = { ok: false, output: 'identity-trial: a trial is already running (applying, keys GPON_SN); keep or revert it first\n' };
  { const f = globalThis.fetch;
    globalThis.fetch = async (p, o = {}) => { const r = await f(p, o); if (o.method === 'POST') now = run('applying', { seconds_left: '600' }); return r; };
    await put({ GPON_SN: 'ABCD00000002' });
    ok(EDITS.has('GPON_SN') && /was not tried: a trial is already running/.test(textOf(out)), 'login trial: a refusal is no try, also when another browser tries the same key');
    reset(); now = st({}); answer = { ok: false, output: '', error: 'the script did not answer in time' };
    globalThis.fetch = async (p, o = {}) => { const r = await f(p, o); if (o.method === 'POST') now = run('applying', { seconds_left: '600', keys: 'GPON_SN,LOID' }); return r; };
    await put({ LOID: 'x', GPON_SN: 'ABCD00000002' });
    ok(!EDITS.size && !textOf(out) && /^Trying/.test(band()), 'login trial: one that runs after all is followed, in whatever order it was typed: ' + textOf(out));
    globalThis.fetch = f; }
  answer = { ok: true, output: '' };

  /* The end of one comes by itself, and draws the fields again under who types. */
  { const keepFocus = El.prototype.focus, qs = doc.querySelector;
    El.prototype.focus = function focus() { doc.activeElement = this; };
    reset(); now = run('watching', { seconds_left: '5' });
    await it.renderIdentityTrial();
    const old = new El('input'), drawn = new El('input');
    let sel = null;
    old.id = 'f-NTP_SERVER'; old.selectionStart = 2; old.selectionEnd = 4;
    old.setSelectionRange = () => {}; drawn.setSelectionRange = (...a) => { sel = a; };
    doc.querySelector = (s) => (s === '#f-NTP_SERVER' ? drawn : qs(s));
    doc.activeElement = old;
    now = st({ outcome: 'kept', keys: 'GPON_SN', started: '800', event_uptime: '1500' });
    await tick();
    ok(doc.activeElement === drawn && String(sel) === '2,4', 'login trial: its end keeps the focus and the caret in the field typed in');
    reset(); now = st({}); after = run('applying', { seconds_left: '610' }); sel = null;
    { const f = globalThis.fetch;
      globalThis.fetch = async (p, o = {}) => { if (o.method === 'POST') doc.activeElement = old; return f(p, o); };
      await put({ GPON_SN: 'ABCD00000002' });
      globalThis.fetch = f; }
    ok(doc.activeElement === drawn && String(sel) === '2,4', 'login trial: and so does its start, for who typed on while it was sent');
    El.prototype.focus = keepFocus; doc.querySelector = qs;
    delete doc.activeElement; }

  /* What was pressed goes away: the focus goes to the words of the bar. */
  { const keepFocus = El.prototype.focus;
    El.prototype.focus = function focus() { doc.activeElement = this; };
    const words = doc.querySelector('#idtrial-text'), f = globalThis.fetch;
    /* As a browser does with the focus of a button that is turned off. */
    globalThis.fetch = async (p, o = {}) => { if (o.method === 'POST' && doc.activeElement && doc.activeElement.disabled) doc.activeElement = doc.body; return f(p, o); };
    reset(); now = st({}); after = run('applying', { seconds_left: '610' });
    doc.activeElement = doc.querySelector('#save');
    await put({ GPON_SN: 'ABCD00000002' });
    ok(doc.activeElement === words && words.tabIndex === -1, 'login trial: after the Save the focus is on the bar');
    after = null; now = run('watching', { seconds_left: '300' });
    await it.renderIdentityTrial();
    answer = { ok: false, output: 'identity-trial: not now\n' }; doc.activeElement = btn('keep');
    await btn('keep').onclick();
    ok(doc.activeElement === btn('keep'), 'login trial: a keep that is refused keeps the focus on its button');
    answer = { ok: true, output: '' };
    await btn('keep').onclick();
    ok(doc.activeElement === words, 'login trial: one that is taken gives it to the bar');
    doc.activeElement = doc.body;
    now = run('reverting', { reason: 'line_down' });
    await it.renderIdentityTrial();
    ok(doc.activeElement === doc.body, 'login trial: and a change of phase takes it from nowhere else');
    globalThis.fetch = f; El.prototype.focus = keepFocus;
    delete doc.activeElement; }

  /* A minute less is shown and not read out. */
  { reset(); now = run('watching', { seconds_left: '421' });
    await it.renderIdentityTrial();
    const words = doc.querySelector('#idtrial-text'), first = [...words.childNodes];
    now = run('watching', { seconds_left: '361' });
    await it.renderIdentityTrial();
    ok(/for 6 minutes more and then/.test(band()) && words.childNodes.length === first.length && words.childNodes.every((c, i) => c === first[i])
       && first.find((c) => textOf(c) === '6 minutes').getAttribute('aria-live') === 'off', 'login trial: the time left changes alone, in a part that is not live: ' + band()); }

  /* What the wizard points to. */
  now = st({}); await it.renderIdentityTrial();
  const plain = it.identityTrialActive();
  now = st({ safe_mode_boot: '1' }); await it.renderIdentityTrial();
  ok(plain && !it.identityTrialActive(), 'login trial: the wizard does not send there in a safe-mode boot, which stores the login');

  /* The other ends, from the status alone. */
  const text = (o, w) => { const v = it.trialView(st(o), w); return v ? `${v.head} ${v.text}|${['bad', 'keep', 'back', 'dismiss'].filter((k) => v[k])}` : null; };
  ok(text({}) === null, 'login trial: no trial since the boot, no bar');
  for (const [what, o, re] of [
    ['refused, and back up', { outcome: 'reverted', reason: 'refused', revert_result: 'ok' }, /went back.*OLT refused.*not stored\. The line came back up\.\|dismiss$/],
    ['no light', { outcome: 'reverted', reason: 'no_light', revert_result: 'no_light' }, /no light from the OLT.*stayed down\.\|dismiss$/],
    ['no line with either', { outcome: 'reverted', reason: 'timeout', revert_result: 'timeout' }, /did not reach O5.*did not come up with the stored one\./],
    ['asked for on a line that was up, then down', { outcome: 'reverted', reason: 'asked', revert_result: 'timeout' }, /not stored\. The line did not come up with the stored one\.\|dismiss$/],
    ['asked for', { outcome: 'reverted', reason: 'asked', revert_result: 'ok' }, /^The stick went back to the stored ISP login\. The new one was not stored/],
    ['a reason it does not know', { outcome: 'reverted', reason: 'sunspots', revert_result: 'ok' }, /The change failed \(sunspots\)/],
    ['going back', { phase: 'reverting', watcher: '9', reason: 'refused' }, /Going back.*OLT refused.*down while the stick registers\.\|$/],
    ['back failed', { phase: 'revert_failed', outcome: 'revert_failed' }, /could not go back.*\|bad,back$/],
    ['storing', { phase: 'storing', watcher: '9' }, /^Storing the new ISP login\. \|$/],
    ['not stored', { outcome: 'store_failed' }, /could not be stored.*\|bad,dismiss$/],
    ['stored in part', { outcome: 'store_mixed' }, /Only a part.*\|bad,dismiss$/],
    ['the watcher gone, registering', { phase: 'applying' }, /stopped.*\|bad,back$/],
    ['the watcher gone, watching', { phase: 'watching' }, /stopped.*\|bad,keep,back$/],
    ['the watcher gone, storing', { phase: 'storing' }, /in part.*\|bad,back$/],
    ['the watcher gone, going back', { phase: 'reverting' }, /stopped.*\|bad,back$/]]) {
    ok(re.test(text(o)), `login trial: ${what}: ${text(o)}`);
  }
  polls = []; now = st({ phase: 'revert_failed', outcome: 'revert_failed' });
  await it.renderIdentityTrial();
  ok(!polls.length && box.classList.contains('hot'), 'login trial: when nothing on the stick goes on, nothing is polled');

  ok(/^\s*renderIdentityTrial\(\);/m.test(readFileSync(join(root, 'web', 'app.js'), 'utf8')) && /^wireIdentityTrial\(\);/m.test(readFileSync(join(root, 'web', 'app.js'), 'utf8')),
     'login trial: the page asks once when it opens');
  ok(/identityTrialActive\(\) \? 'On a line that works, change the login in Settings/.test(readFileSync(join(root, 'web', 'wizard.js'), 'utf8')),
     'login trial: the wizard says where it is');
  const html = readFileSync(join(root, 'web', 'index.html'), 'utf8');
  for (const id of ['idtrial', 'idtrial-text', 'idtrial-keep', 'idtrial-back', 'idtrial-dismiss', 'idtrial-out']) {
    ok(html.includes(`id="${id}"`), `login trial: index.html has #${id}`);
  }
  EDITS.clear(); out.textContent = '';
  [globalThis.confirm, globalThis.fetch, S.SETTINGS, S.VALUES, S.FW, globalThis.setTimeout, , S.REBOOTING] = keep;
}

/* --- rarely needed settings, rows without effect, links to a setting -------- */
{
  const C = await import(join(root, 'web', 'config.js'));
  const { VLAN_SET } = state;
  const keep = [S.SETTINGS, S.VALUES, S.FW, S.DEFAULTS, doc.querySelector];
  for (const h of GROUP_HOSTS) doc.querySelector(h).id = h.slice(1);
  const said = ['#lc-finding', '#safe-text', '#fallback-text', '#err', '#saveout', '#restore-out'].map((id) => doc.querySelector(id));
  const reset = (values = {}, fw = {}) => {
    EDITS.clear(); said.forEach((x) => { x.textContent = ''; });
    doc.querySelector('#filter').value = ''; doc.querySelector('#expert').open = false;
    S.SETTINGS = Object.fromEntries(SETT.map((r) => [r.name, r]));
    S.VALUES = values; S.DEFAULTS = {};
    S.FW = { ...API['/api/firmware'], ...fw };
    for (const g of ['line', 'vlan', 'identity', 'network', 'services']) { const f = fold(g); if (f && f.open) { f.open = false; f.ontoggle(); } }
    C.showConfig();
  };
  const fold = (g) => doc.querySelector('#set-' + g).children.find((c) => c.tagName === 'details' && /\brare\b/.test(c.className)) || null;
  const names = (n) => { const o = []; walk(n, (x) => { if (x.classList && x.classList.contains('setting')) o.push(x.dataset.name); }); return o; };
  const inFold = (g) => (fold(g) ? names(fold(g)) : []);
  const drawn = (g) => names(doc.querySelector('#set-' + g));
  const out = (g) => drawn(g).filter((n) => !inFold(g).includes(n));
  const count = (g) => Number((/Rarely needed \((\d+)\)/.exec(textOf(doc.querySelector('#set-' + g))) || [])[1] || 0);
  const place = (n) => (['line', 'vlan', 'identity', 'network', 'services'].some((g) => inFold(g).includes(n)) ? 'fold'
    : ['line', 'vlan', 'identity', 'network', 'services'].some((g) => out(g).includes(n)) ? 'out' : 'none');
  const rare = SETT.filter((r) => r.rare === 'yes').map((r) => r.name);

  reset();
  const TABS = ['line', 'vlan', 'identity', 'network', 'services'];
  ok(rare.length > 10 && rare.every((n) => place(n) === (n === 'IGMP_PON_DROP' ? 'none' : 'fold')),
     `rare: ${rare.length} keys are folded on a stick that uses none, less the one IGMP snooping hides`);
  ok(TABS.every((g) => count(g) === inFold(g).length && count(g) > 0), 'rare: each fold says how many are in it: ' + TABS.map(count));
  ok(TABS.every((g) => fold(g).tagName === 'details' && !fold(g).open && doc.querySelector('#set-' + g).children.at(-1) === fold(g)),
     'rare: a closed native details, at the end of its subtab');
  const never = ['GPON_SN', 'GPON_PLOAM_PASSWD', 'LOID', 'LOID_PASSWD', 'LAN_IP_ADDR', 'LAN_SUBNET', 'ELAN_MAC_ADDR', 'MGMT_VLAN',
    'NTP_SERVER', 'ONU_VENDOR_ID', 'GPON_ONU_MODEL', 'ONU_HW_VERSION', 'HOST_SERDES', 'HOST_AUTONEG', 'ODI_DEVICE_NAME',
    ...VLAN_SET.filter((n) => n !== 'SVLAN_TPID_8100')];
  ok(never.every((n) => !rare.includes(n)), 'rare: no key a new user may have to fill in');

  /* Every way in. */
  reset({ HOST_PAUSE: '1', OMCI_MCAST_VID: '210', LOID_OLD: 'x' });
  ok(['HOST_PAUSE', 'OMCI_MCAST_VID', 'LOID_OLD'].every((n) => place(n) === 'out') && count('network') === inFold('network').length,
     'rare: a value that is not the default stands above the fold, and is not counted');
  reset({ HOST_PAUSE: '0', SFP_HOST_DDM: '1', OLT_SW_DOWNLOAD: 'accept', OMCI_MCAST_VID: '' });
  ok(['HOST_PAUSE', 'SFP_HOST_DDM', 'OLT_SW_DOWNLOAD', 'OMCI_MCAST_VID'].every((n) => place(n) === 'fold'),
     'rare: a stored default is still the default');
  EDITS.set('OMCI_UNI_LOCK', '1'); renderAll();
  ok(place('OMCI_UNI_LOCK') === 'out', 'rare: an edit made elsewhere (the wizard, a button of the VLAN question) brings the row out');
  EDITS.clear(); renderAll();
  ok(place('OMCI_UNI_LOCK') === 'out', 'rare: and it stays while the view is open, so nothing goes under the cursor');
  C.showConfig();
  ok(place('OMCI_UNI_LOCK') === 'fold', 'rare: the next time the view opens it is back in the fold');
  EDITS.set('OMCI_MCAST_VID', '99999'); renderAll();
  ok(place('OMCI_MCAST_VID') === 'out', 'rare: so does a value that is refused');
  for (const [i, text, name] of [[0, 'O7. GPON_KEEP_DISABLE keeps it across restarts of the stick.', 'GPON_KEEP_DISABLE'],
    [1, 'It also turned off "Honour an OLT lock of the Ethernet port".', 'OMCI_UNI_LOCK'],
    [4, 'HOST_PAUSE was refused.', 'HOST_PAUSE'], [5, 'OLT_SW_DOWNLOAD could not be restored.', 'OLT_SW_DOWNLOAD']]) {
    reset(); said[i].textContent = text; C.showConfig();
    ok(place(name) === 'out', `rare: ${name}, named by an open message, is in sight`);
  }

  /* While somebody works inside the fold. */
  reset();
  fold('network').open = true; fold('network').ontoggle();
  EDITS.set('HOST_PAUSE', '1'); renderAll();
  ok(place('HOST_PAUSE') === 'fold' && fold('network').open, 'rare: a row edited in the open fold stays there, and the fold stays open');
  S.VALUES.HOST_PAUSE = '1'; EDITS.clear(); renderAll();
  ok(place('HOST_PAUSE') === 'fold' && fold('network').open, 'rare: also after the save');
  const f0 = fold('network'); f0.open = false; f0.ontoggle();
  ok(place('HOST_PAUSE') === 'out' && !fold('network').open && count('network') === inFold('network').length,
     'rare: closing the fold does not hide what was set in it');

  /* A link to a key: the row takes the focus, every fold around it opens. */
  const linked = (name) => {
    let row = null, got = null, moved = 0;
    const outer = { open: false };   /* Expert settings, which index.html draws */
    const real = keep[4];
    doc.querySelector = (sel) => {
      if (!sel.startsWith('.sub:not([hidden]) .setting[data-name=')) return real(sel);
      for (const h of [...GROUP_HOSTS, '#sections']) walk(real(h), (x) => { if (x.dataset && x.dataset.name === name && x.classList.contains('setting')) row = x; });
      if (!row) return null;
      const up = (n) => { for (let p = n.parentNode; p; p = p.parentNode) if (p.tagName === 'details') return p; return outer; };
      const wire = (d) => { if (d) { d.parentElement = { closest: () => null }; d.closest = () => d; } return d; };
      row.closest = () => wire(up(row));
      row.scrollIntoView = () => { moved++; };
      row.focus = () => { got = row.tabIndex === -1 ? name : null; };   /* a row with nothing to type in */
      row.querySelector = () => { let c = null; walk(row, (x) => { if (!c && ['input', 'select'].includes(x.tagName)) c = x; }); if (c) c.focus = () => { got = c.dataset.name || name; }; return c; };
      return row;
    };
    C.showConfig(name);
    doc.querySelector = real;
    return { got, moved, open: row && row.closest() ? row.closest().open : null };
  };
  for (const n of rare) {
    reset();
    const r = linked(n);
    ok(r.got === n && r.moved === 1 && (r.open === null || r.open === true), `link: #config/${n} opens to its row and gives it the focus`);
  }
  renderAll();
  ok(rare.every((n) => { reset(); linked(n); renderAll(); return place(n) === 'fold' ? TABS.some((g) => inFold(g).includes(n) && fold(g).open) : n === 'IGMP_PON_DROP' || n.startsWith('LOID'); }),
     'link: the fold stays open when the rows are drawn again');
  reset();
  ok(linked('OMCI_POTS_PORTS').open === true, 'link: a fold drawn by the page itself, Expert settings, opens too');
  reset({ LAN_ENABLE_IP2: '0' });
  ok(!drawn('network').includes('LAN_IP_ADDR2') && linked('LAN_IP_ADDR2').moved === 1 && drawn('network').includes('LAN_IP_ADDR2'),
     'link: a key without effect now is shown when it is asked for');
  reset();
  ok(C.viewOf('LOID_OLD') === 'config/line' && C.viewOf('OMCI_POTS_PORTS') === 'config/identity' && C.viewOf('HOST_SERDES') === 'config/network'
     && C.viewOf('ODI_DEVICE_NAME') === 'system/access' && C.viewOf('OMCI_CUSTOM_ME') === 'config/stock' && C.viewOf('NO_SUCH_KEY') === null,
     'link: the view of a key is known without naming the subtab');
  {
    const app = readFileSync(join(root, 'web', 'app.js'), 'utf8');
    const re = new RegExp(/const keyIn = \(h\) => \(\/(.+)\/\.exec/.exec(app)[1]);
    ok([['config/LOID', 'LOID'], ['config/line/LOID', 'LOID'], ['config/line/SVLAN_TPID_8100', 'SVLAN_TPID_8100'], ['config/line', undefined],
      ['config', undefined], ['system/access', undefined], ['omci/LOID', undefined]].every(([h, k]) => (re.exec(h) || [])[1] === k),
    'link: the address of a setting, with or without its subtab');
    ok(/if \(Object\.hasOwn\(OLD, h\)\) h = OLD\[h\];/.test(app), 'link: #constructor is no old name of a view, it opens Status');
    ok(/if \(tab === 'config' \|\| key\) showConfig\(key\);/.test(app), 'link: opening a Config view places the rows again');
    const html = readFileSync(join(root, 'web', 'index.html'), 'utf8') + readFileSync(join(root, 'web', 'phone.js'), 'utf8');
    const links = [...html.matchAll(/#config\/([A-Z][A-Z0-9_]+)/g)].map((m) => m[1]);
    ok(links.length === 2 && links.every((n) => C.viewOf(n)), 'link: the Phone page links to the keys it names: ' + links);
  }

  /* The search on Stock keys. */
  const found = (q) => { doc.querySelector('#filter').value = q; renderAll(); const a = []; walk(doc.querySelector('#sections'), (x) => { if (x.tagName === 'a') a.push(x.href); }); return a; };
  reset();
  ok(found('host_pause').join() === '#config/network/HOST_PAUSE' && !/No key matches/.test(textOf(doc.querySelector('#sections'))),
     'search: a key of another subtab is a link to it');
  ok(found('mld').includes('#config/services/MLD_SNOOPING') && found('Honour an OLT').join() === '#config/identity/OMCI_UNI_LOCK',
     'search: by its name too, also for one that is not drawn now');
  ok(found('zzz').length === 0 && /No key matches/.test(textOf(doc.querySelector('#sections'))) && found('').length === 0, 'search: no match says so, and no words list nothing');

  /* A row that does nothing now. */
  reset({ LAN_ENABLE_IP2: '0', IGMP_SNOOPING: '0' });
  ok(!drawn('network').includes('LAN_IP_ADDR2') && !drawn('network').includes('LAN_SUBNET2') && !drawn('services').includes('MLD_SNOOPING')
     && /More settings when it is on: [^.]*\(LAN_IP_ADDR2\), [^.]*\(LAN_SUBNET2\)\./.test(textOf(doc.querySelector('#set-network'))),
     'no effect: the rows of a setting that is off are left out, and named under it');
  EDITS.set('LAN_ENABLE_IP2', '1'); EDITS.set('IGMP_SNOOPING', '1'); renderAll();
  ok(drawn('network').includes('LAN_IP_ADDR2') && drawn('services').includes('MLD_SNOOPING') && inFold('services').includes('IGMP_PON_DROP')
     && !/More settings/.test(textOf(doc.querySelector('#set-network'))), 'no effect: they come when it is turned on, before the save');
  reset({ LAN_ENABLE_IP2: '0', LAN_IP_ADDR2: '192.168.7.1' });
  ok(out('network').includes('LAN_IP_ADDR2') && /Not editable now/.test(textOf(doc.querySelector('#set-network'))) && !drawn('network').includes('LAN_SUBNET2'),
     'no effect: a row with a stored value is never left out');

  /* What an empty field says. */
  const field = (n) => { let f = null; for (const h of GROUP_HOSTS) walk(doc.querySelector(h), (x) => { if (x.dataset && x.dataset.name === n && x.tagName === 'input') f = x; }); return f; };
  reset({ GPON_SN: '4F44490012345678' });
  ok(field('OMCC_VER').placeholder === 'empty: 128 (0–255)' && field('SYSLOG_SERVER').placeholder === 'empty: off'
     && field('VLAN_MANU_TAG_VID') === null && field('LAN_IP_ADDR').placeholder === '', 'empty: the field says what the image does, or nothing when that is not known');
  ok(SETT.filter((r) => r.empty && field(r.name)).every((r) => field(r.name).placeholder.startsWith('empty: ')), 'empty: every known one is said');
  for (const [sn, says] of [['ABCD12345678', 'empty: ABCD, the start of the serial number'], ['4142434412345678', 'empty: ABCD, the start of the serial number'],
    ['4F44490012345678', 'empty: the start of the serial number'], [undefined, 'empty: the start of the serial number']]) {
    reset({ GPON_SN: sn });
    ok(field('ONU_VENDOR_ID').placeholder === says, `empty: the vendor id with the serial ${sn}: ${says}`);
  }
  reset({ LOID: '', GPON_ONU_MODEL: '', SYSLOG_SERVER: '' }, { defaultauth: true });
  ok(field('LOID').placeholder === 'not shown until the reboot' && field('GPON_ONU_MODEL').placeholder === 'not shown until the reboot'
     && field('SYSLOG_SERVER').placeholder === 'empty: off', 'empty: a withheld value is not called empty');
  reset({ LOID_OLD: '' }, { defaultauth: true });
  ok(place('LOID_OLD') === 'out', 'rare: a withheld value may be set, so its row is in sight');
  ok(/not shown until the reboot/.test(textOf(doc.querySelector('#set-line'))) && !/\(empty\)/.test(textOf(doc.querySelector('#set-line'))),
     'empty: nor is a withheld value that has no field of its own');
  {
    const c = readFileSync(join(root, 'src', 'routes.c'), 'utf8');
    const page = readFileSync(join(root, 'web', 'config.js'), 'utf8');
    const list = (s, re) => [...re.exec(s)[1].matchAll(/["']([A-Z0-9_]+)["']/g)].map((m) => m[1]).sort().join();
    ok(list(c, /identity_keys\[\] = \{([^}]*)\}/) === list(page, /const WITHHELD = \[([^\]]*)\]/), 'empty: the withheld keys are the ones confd withholds');
  }

  /* A changed identity value that the OLT does not get says so at its field. */
  const untold = (n) => { let hit = null; for (const h of GROUP_HOSTS) walk(doc.querySelector(h), (x) => { if (x.classList && x.classList.contains('setting') && x.dataset.name === n) walk(x, (y) => { if (y.tagName === 'div' && /^The OLT will not see this value/.test(y.textContent) && !y.hidden) hit = y; }); }); return !!hit; };
  const type = (n, v) => { const f = field(n); f.value = v; f.oninput(); };
  const gated = SETT.filter((r) => /omci-identity\.on/.test(r.reader)).map((r) => r.name);
  reset({ HW_HWVER: 'HW-2.1' });
  ok(gated.length === 7 && gated.every((n) => !untold(n)), 'not reported: an empty row says nothing, the switch above does');
  reset({ GPON_ONU_MODEL: 'IGD', OMCC_VER: '160' });
  ok(untold('GPON_ONU_MODEL') && untold('OMCC_VER') && !untold('ONU_HW_VERSION'), 'not reported: a stored value says at its field that it is not sent');
  reset({ HW_HWVER: 'HW-2.1' });
  for (const n of gated) type(n, '7');
  ok(gated.every(untold), 'not reported: every identity field that is changed says that the OLT will not see it');
  renderAll();
  ok(gated.every(untold), 'not reported: also when the rows are drawn again');
  type('GPON_ONU_MODEL', '');
  ok(!untold('GPON_ONU_MODEL'), 'not reported: gone with the change');
  type('LOID', 'x');
  ok(!untold('LOID'), 'not reported: not on a key that the switch does not hold back');
  reset({}, { switches: { 'omci-identity.on': true } });
  for (const n of gated) type(n, '7');
  ok(gated.every((n) => !untold(n)), 'not reported: nothing with the switch on');

  /* Other firmware. */
  reset();
  S.SETTINGS = Object.fromEntries(SETT.filter((r) => !rare.includes(r.name) || r.name === 'LOID_OLD').map((r) => [r.name, r]));
  C.showConfig();
  ok(count('line') === 1 && TABS.slice(1).every((g) => !fold(g)), 'older firmware: a fold counts the keys it has, and an empty one is not drawn');
  S.SETTINGS = Object.fromEntries(SETT.map(({ rare: r, empty: e, ...rest }) => [rest.name, rest]));
  C.showConfig();
  ok(TABS.every((g) => !fold(g)) && field('OMCC_VER').placeholder === '0–255', 'older table: without the columns every row is in sight, as before');
  S.SETTINGS = {};
  const schema = S.SCHEMA;
  S.SCHEMA = schema.map((r) => (r.name === 'LAN_IP_ADDR2' ? { ...r, common: 'yes' } : r));
  C.showConfig();
  ok(TABS.every((g) => !fold(g)) && names(doc.querySelector('#set-network')).includes('LAN_IP_ADDR2') && !/More settings when/.test(TABS.map((g) => textOf(doc.querySelector('#set-' + g))).join()),
     'stock firmware: no fold, nothing left out');
  S.SCHEMA = schema;

  reset();
  [S.SETTINGS, S.VALUES, S.FW, S.DEFAULTS] = keep;
  EDITS.clear();
}

/* --- Watch live: the receive level once a second (light.js) -------------- */
{
  const L = await import(join(root, 'web', 'light.js'));
  const { renderStatus: status } = await import(join(root, 'web', 'status.js'));
  const near = (a, b) => JSON.stringify(a) === JSON.stringify(b);

  /* The pure parts. */
  ok(L.reading({ raw: 'RTK.0> pon get transceiver rx-power\nRx Power: -22.924298  dBm\nRTK.0> exit\n' }) === -22.924298
     && L.reading({ raw: 'Rx Power: -inf  dBm' }) === null && L.reading({ ok: false, error: 'diag failed' }) === undefined
     && L.reading({ raw: 'Rx Power: 8.164799 dBm' }) === undefined && L.reading(null) === undefined,
     'live: a level, no light and no answer are three things');
  ok(near(L.trim([{ at: 0 }, { at: 1 }, { at: 9 }], 120001), [{ at: 1 }, { at: 9 }]), 'live: two minutes are kept');
  ok(near(L.axis([-20.4, -20.5], null), [-22, -18]) || near(L.axis([-20.4, -20.5], null), [-23, -19]), 'live: the axis spans at least 4 dB: ' + L.axis([-20.4, -20.5], null));
  ok(near(L.axis([-20], null), [-22, -18]) && near(L.axis([-24.2, -18.1], null), [-25, -17]), 'live: and holds every reading');
  ok(near(L.axis([-20.9, -19.2], [-22, -18]), [-22, -18]) && near(L.axis([-22.1], [-22, -18]), [-24, -20])
     && L.axis([-20.4, -20.5], [-34, -18])[0] > -24 && L.axis([], null) === null,
     'live: it stands still while the readings fit, and comes back after a deep drop: ' + L.axis([-22.1], [-22, -18]));
  /* The zones behind the line are those of the meter: tight() from each limit. */
  const zone = L.bands([-28, -18]);
  ok(/--lt-out\) 10%, var\(--lt-edge\) 10% 32\.8%, var\(--lt-mid\) 48% /.test(zone) && L.bands([-30, -4]) !== zone,
     'live: red under -27 dBm, yellow near it, green above: ' + zone);
  ok(L.sentence(-20.0, -20.8, -20) === '0.8 dB better than when you started. Best so far −20.00 dBm.'
     && /^1\.2 dB worse than/.test(L.sentence(-22, -20.8, -20)) && /^No change since/.test(L.sentence(-20.71, -20.8, -20))
     && /^0\.1 dB better/.test(L.sentence(-20.7, -20.8, -20)), 'live: the change in words, under 0.1 dB is none');
  ok(L.sentence(null, null, null) === 'No light.' && L.sentence(null, -20, -19) === 'No light. Best so far −19.00 dBm.'
     && /none when you started/.test(L.sentence(-20, null, -20)), 'live: no light in words, also at the start');
  ok(/stronger.*Strongest so far/.test(L.sentence(-5, -9, -5)) && /weaker/.test(L.sentence(-9, -5, -5)),
     'live: above the window more light is not called better');
  const P = (v) => v.map((x, i) => ({ at: i * 1000, v: x }));
  ok((L.path(P([-20, -21, null, -20, undefined, -21]), 5000, [-22, -20]).match(/M/g) || []).length === 3
     && !/NaN|null/.test(L.path(P([null, undefined, -21]), 2000, [-22, -20])), 'live: a second without light or answer is a gap');

  /* The run, on a clock of its own. */
  const keep = [globalThis.fetch, globalThis.setTimeout, globalThis.clearTimeout, performance.now, S.REBOOTING, S.BUNDLING];
  const html = readFileSync(join(root, 'web', 'index.html'), 'utf8');
  const go = doc.querySelector('#lt-go'), note = doc.querySelector('#lt-note'), line = () => doc.querySelector('#lt-line').attrs.d || '', say = () => textOf(doc.querySelector('#lt-say'));
  let t = 5e6, timers = [], n = 0, asked = 0, out = 0, most = 0, answer = '-20.00', hold = null;
  performance.now = () => t;
  globalThis.setTimeout = (f, ms, ...a) => { timers.push({ id: ++n, f, ms, a }); return n; };
  globalThis.clearTimeout = (id) => { timers = timers.filter((x) => x.id !== id); };
  globalThis.fetch = async (p) => {
    if (p !== '/api/light') throw new Error('unexpected fetch: ' + p);
    asked++; out++; most = Math.max(most, out);
    try {
      if (hold) await hold;
      if (answer === null) throw new Error('Failed to fetch');
      if (typeof answer === 'number') return { ok: false, status: answer, json: async () => ({ error: 'not found' }) };
      return { ok: true, status: 200, json: async () => ({ ok: true, raw: `RTK.0> pon get transceiver rx-power\nRx Power: ${answer}  dBm\n` }) };
    } finally { out--; }
  };
  const settle = async () => { for (let i = 0; i < 20; i++) await null; };
  const second = async (v, ms = 1000) => {
    if (v !== undefined) answer = v;
    t += ms;
    const due = timers.filter((x) => x.ms === 1000);
    timers = timers.filter((x) => x.ms !== 1000);
    for (const x of due) x.f(...x.a);
    await settle();
  };
  const press = async (v) => { if (v !== undefined) answer = v; go.onclick(); await settle(); };
  const running = () => textOf(go) === 'Stop' && timers.length === 1;
  const stopped = (re) => textOf(go) === 'Watch live' && timers.length === 0 && re.test(textOf(note));
  S.REBOOTING = S.BUNDLING = false;
  let again = 0;
  L.wireLight(() => { again++; });

  ok(/<div class="meter" id="rx"><\/div>\s*<button id="lt-go" type="button"[^>]*>Watch live<\/button>/.test(html) && !/id="lt-go"[^>]*quiet/.test(html)
     && ['lt-note', 'light', 'lt-say', 'lt-at', 'lt-y', 'lt-plot', 'lt-grid', 'lt-edge', 'lt-line', 'lt-limit', 'lt-cross', 'lt-from', 'lt-to'].every((id) => html.includes(`id="${id}"`)),
     'live: the button and the line are beside the meter, not in it, with or without light');

  /* Storage and the document are watched: nothing may be kept. */
  const stores = [];
  const store = { getItem: () => null, setItem: (k) => stores.push(k), removeItem: () => {} };
  const had = ['localStorage', 'sessionStorage'].map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]);
  for (const [k] of had) Object.defineProperty(globalThis, k, { value: store, configurable: true, writable: true });

  await press('-20.80');
  ok(running() && asked === 1 && /No change/.test(say()) && textOf(doc.querySelector('#rx')).includes('−20.80'), 'live: a press asks at once, and the meter shows it');
  await second('-20.00');
  ok(asked === 2 && /^0\.8 dB better than when you started/.test(say()) && textOf(doc.querySelector('#rx')).includes('−20.00') && textOf(doc.querySelector('#rx')).includes('7.0 dB'),
     'live: each second the figure, the margins and the sentence follow');
  {
    const before = line();
    status('RTK.0> pon get transceiver rx-power\nRx Power: -20.00  dBm\n');
    ok(line() === before && before !== '' && running() && doc.querySelector('#light').hidden === false, 'live: a status poll leaves the line, the button and the run alone');
  }
  await second('-inf');
  await second('-20.10');
  ok((line().match(/M/g) || []).length === 2 && !/0\.7 dB/.test(textOf(doc.querySelector('#lt-at'))), 'live: a second without light breaks the line');
  await second('-inf');
  ok(/^No light\. Best so far −20\.00 dBm\.$/.test(say()), 'live: and it is said');
  await second('-38.20');
  ok(/^No light/.test(say()), 'live: a level below the scale of the meter is no light');

  /* The pointer. */
  doc.querySelector('#lt-plot').getBoundingClientRect = () => ({ left: 100, width: 1000 });
  doc.querySelector('#lt-plot').onpointermove({ clientX: 100 + 1000 * (1 - 2 / 120) });
  ok(textOf(doc.querySelector('#lt-at')) === '−20.10 dBm, 2 s ago', 'live: the pointer reads a value and how long ago: ' + textOf(doc.querySelector('#lt-at')));
  doc.querySelector('#lt-plot').onpointerleave({ pointerType: 'mouse' });
  ok(doc.querySelector('#lt-cross').hidden === true && textOf(doc.querySelector('#lt-at')) === '', 'live: and leaves nothing behind');

  /* One request at a time, also over a stop and a new start. */
  {
    let free;
    hold = new Promise((r) => { free = r; });
    const from = asked;
    await second('-20.00');
    await second(); await second();
    ok(asked === from + 1 && out === 1, 'live: a slow answer is waited for, not asked again');
    go.onclick(); go.onclick();
    await second(); await second();
    ok(asked === from + 1 && textOf(go) === 'Stop', 'live: a new start waits for the request of the old one');
    hold = null; free();
    timers = timers.filter((x) => x.ms === 1000);
    await settle();
    ok(line() === '' && /^Reading/.test(say()), 'live: an answer to the old run is not a reading of the new one');
    await second('-20.00');
    ok(asked === from + 2 && most === 1, 'live: never two requests at once');
  }

  /* Each way to stop, and the line that stays. */
  go.onclick();
  ok(stopped(/^$/) && doc.querySelector('#light').hidden === false && line() !== '' && textOf(doc.querySelector('#lt-to')) === 'stopped', 'live: Stop freezes the line, and it does not say now');
  await press('-20.00');
  doc.hidden = true; doc.dispatchEvent({ type: 'visibilitychange' });
  ok(stopped(/background/) && line() !== '', 'live: a hidden tab stops it');
  doc.hidden = false; doc.dispatchEvent({ type: 'visibilitychange' });
  ok(stopped(/background/), 'live: and it does not start again by itself');
  await press();
  L.stopLight('Stopped when you left this view.');
  ok(stopped(/left this view/) && /if \(view !== 'status'\) stopLight\(/.test(readFileSync(join(root, 'web', 'app.js'), 'utf8')), 'live: so does another view');
  for (const [flag, re] of [['REBOOTING', /restarting/], ['BUNDLING', /bundle/]]) {
    await press();
    S[flag] = true;
    const from = asked;
    await second();
    ok(stopped(re) && asked === from, `live: ${flag} stops it without another request`);
    S[flag] = false;
  }
  await press();
  await second(null); await second(null);
  ok(running() && textOf(note) === '' && /^No change/.test(say()), 'live: two failed readings are tried again, without words');
  await second('-20.00');
  ok(running() && textOf(note) === '' && (line().match(/M/g) || []).length === 2, 'live: a good one starts the count over, with a gap between');
  await second('-18.00');
  await second(null); await second(null); await second(null);
  ok(running() && /does not answer.*keeps trying.*switch the port off/.test(textOf(note)) && /^No answer\. Best so far −18\.00/.test(say())
     && doc.querySelector('#err').hidden && again === 0, 'live: three in a row are said, without the error box, and it goes on asking');
  {
    const from = asked;
    for (let i = 0; i < 40; i++) await second(null, 4000);
    ok(running() && asked === from + 40 && line() === '', 'live: also over a gap longer than the line, which has then left the axis');
    await second('-19.00', 4000);
    ok(running() && textOf(note) === '' && /^1\.0 dB better than when you started\. Best so far −18\.00/.test(say()) && again === 1,
       'live: it goes on by itself, from the same start and best, and the page is read again');
    ok(/^M100 /.test(line()), 'live: and the new reading stands at now');
    await second(null); await second(null);
    await second('-19.00');
    const xs = [...line().matchAll(/M([\d.]+) /g)].map((m) => Number(m[1]));
    ok(xs.length === 2 && xs[1] === 100 && Math.abs(xs[0] - 97.5) < 0.01, 'live: a gap is as wide as the time it took: ' + xs);
  }
  /* The stick answers, and there is no level in the answer. */
  await second('8.164799'); await second('8.164799'); await second('8.164799');
  ok(running() && /answers, but gives no reading.*keeps trying/.test(textOf(note)) && !/does not answer|router/.test(textOf(note)),
     'live: a stick that answers without a reading is not called silent: ' + textOf(note));
  await press();
  await press(401);
  ok(stopped(/sign in again/), 'live: a session that ended stops it, and says so');
  await press('-20.00');
  await second('-20.00'); await second('-20.00', 20000);
  ok((line().match(/M/g) || []).length === 2, 'live: readings far apart are not joined');
  await press();
  await press('-20.00');
  ok(textOf(note) === '' && (line().match(/M/g) || []).length === 1, 'live: a new start clears the line and the note');
  await second('-20.00', 599000);
  ok(running(), 'live: it runs up to ten minutes');
  await second('-20.00');
  ok(stopped(/after 10 minutes/), 'live: and stops by itself then');
  await press(404);
  ok(stopped(/This image cannot/) && go.hidden === true && doc.querySelector('#err').hidden, 'live: an image without the route loses the button, with no error box');
  go.hidden = false;

  /* The path loss line is worked out from the reading, so it follows too. */
  status('RTK.0> pon get transceiver rx-power\nRx Power: -20.00  dBm\n', null, { pon_id: 'odn_class 2 reach_extender 0 tol 330' });
  await press('-20.00');
  const lossAt20 = textOf(doc.querySelector('#loss'));
  await second('-22.00');
  ok(/23\.0/.test(lossAt20) && /25\.0/.test(textOf(doc.querySelector('#loss'))), 'live: the path loss follows the reading: ' + textOf(doc.querySelector('#loss')));
  go.onclick();
  status('RTK.0> pon get transceiver rx-power\nRx Power: -20.00  dBm\n');

  /* The limit label: under the line, unless the oldest readings are there. */
  await press('-28.00');
  const limit = doc.querySelector('#lt-limit');
  ok(limit.hidden === false && limit.className === 'over', 'live: the limit label keeps off readings under the limit');
  go.onclick();
  await press('-25.50');
  ok(limit.hidden === false && limit.className === '', 'live: and goes under the line when they are above it');
  go.onclick();

  ok(/^wireLight\(\(\) => refresh\(\)\);$/m.test(readFileSync(join(root, 'web', 'app.js'), 'utf8')), 'live: the page wires the button');

  const css = readFileSync(join(root, 'web', 'style.css'), 'utf8');
  ok(css.includes('[data-stale] .optics > :not(.rx), [data-stale] #rx { opacity: .6; }') && !/\[data-stale\] #p-status \{\s*opacity/.test(css),
     'live: old figures are dimmed, the live view is not');

  const src = readFileSync(join(root, 'web', 'light.js'), 'utf8');
  ok(stores.length === 0 && !/Storage|indexedDB|cookie|method:/.test(src), 'live: nothing is stored, here or on the stick');
  for (const [k, d] of had) { if (d) Object.defineProperty(globalThis, k, d); else delete globalThis[k]; }
  [globalThis.fetch, globalThis.setTimeout, globalThis.clearTimeout, performance.now, S.REBOOTING, S.BUNDLING] = keep;
}

/* --- the files of a backup ------------------------------------------------ */
{
  const { parseFiles, whichStick, planFiles } = await import(join(root, 'web', 'backupfiles.js'));
  const { wireRestore, parseBackup } = await import(join(root, 'web', 'restore.js'));
  const { createHash } = await import('crypto');
  const hash = (b) => createHash('sha256').update(b).digest('hex');
  const block = (name, data) => {
    const b = Buffer.from(data);
    return `<!-- odi-file name=${name} mode=600 size=${b.length} sha256=${hash(b)}\n`
      + (b.toString('base64').match(/.{1,76}/g) || []).map((l) => l + '\n').join('') + '-->\n';
  };
  const file = (values, files, more = '') => '<!-- odi-files format=1 -->\n' + values + '\n'
    + files.map(([n, d]) => block(n, d)).join('') + more + `<!-- odi-end files=${files.length} -->\n`;
  const ID = '<Value Name="GPON_SN" Value="ODIX00000001"/><Value Name="ELAN_MAC_ADDR" Value="00e04c000001"/>';
  const CAL = Buffer.from([0, 1, 2, 255, 45, 45, 62, ...Array(200).keys()]);
  const SAVED = [['europa.data', CAL], ['dropbear.d/ed25519', 'HOSTKEY'], ['dropbear.d/authorized_keys', 'ssh-ed25519 AAAA me\n'],
    ['confd.auth', 'admin:secret'], ['odi.conf', 'NTP_SERVER=x\n'], ['pon-steps', 'x'], ['mystery.bin', 'm'], ['../../etc/passwd', 'p'],
    ['constructor', 'c'], ['confd.hosts', 'a.example.net\n']];

  const good = parseFiles(file(ID, SAVED, '<!-- odi-file-skipped name=big.bin reason=size -->\n'));
  ok(good.present && !good.error && good.files.size === SAVED.length && Buffer.from(good.files.get('europa.data').bytes).equals(CAL)
     && good.skipped.get('big.bin') === 'size', 'files: a backup round-trips its files byte for byte, and names what it skipped');
  ok(parseFiles(file(ID, SAVED).replace(/\n/g, '\r\n')).error === '', 'files: CRLF line ends change nothing');
  const whole = file(ID, SAVED);
  ok(!parseFiles(ID).present && parseFiles(ID).files.size === 0, 'files: a backup from before files has none and no error');
  for (const [what, text] of [
    ['cut before the end line', whole.slice(0, whole.indexOf('<!-- odi-end'))],
    ['cut inside a file', whole.slice(0, whole.indexOf('name=dropbear.d/ed25519') + 130)],
    ['a changed byte', whole.replace('sha256=' + hash(Buffer.from('HOSTKEY')), 'sha256=' + hash(Buffer.from('HOSTKEZ')))],
    ['a file block lost', whole.replace(block('europa.data', CAL), '')],
    ['a damaged block header', whole.replace('name=europa.data mode=600', 'name=europa.data mode=6x0')],
    ['the same file twice', whole.replace('<!-- odi-end', block('europa.data', CAL) + '<!-- odi-end').replace('files=10', 'files=11')],
  ]) ok(/damaged or cut/.test(parseFiles(text).error), 'files: refused when there is ' + what);
  const STORE = '<Config Name="ROOT">\n' + ID + '\n</Config>\n';
  const both = '<!-- odi-files format=1 -->\n<!-- odi-end files=0 -->\n' + STORE + STORE;
  ok(!parseFiles(both).error && [both.slice(0, -5), both.slice(0, -STORE.length), both.slice(0, -STORE.length - 12)]
    .every((x) => /damaged or cut/.test(parseFiles(x).error)), 'files: a backup cut inside the stores is refused');
  ok(/newer version/.test(parseFiles(whole.replace('format=1', 'format=2')).error), 'files: a newer format is refused and says so');
  ok([...parseBackup(whole).keys()].join() === 'GPON_SN,ELAN_MAC_ADDR', 'files: a file block is no key to the settings parser');

  const here = { GPON_SN: 'ODIX00000001', ELAN_MAC_ADDR: '00e04c000001' };
  ok(whichStick(parseBackup(ID), here) === 'same' && whichStick(parseBackup(ID), { ...here, GPON_SN: 'ODIX00000002' }) === 'other'
     && whichStick(parseBackup(ID), { ...here, ELAN_MAC_ADDR: '00e04c000002' }) === 'other'
     && whichStick(parseBackup(ID), { ...here, GPON_SN: '' }) === 'unknown' && whichStick(parseBackup(''), here) === 'unknown',
  'files: same stick only when serial and MAC both match');

  const none = parseFiles(file(ID, []));
  const plan = planFiles(good, none, 'same');
  const ticks = plan.rows.filter((r) => r.ticked).map((r) => r.name).join();
  ok(ticks === 'europa.data,dropbear.d/ed25519,confd.hosts', 'files: on its own stick, the missing ones are ticked, the sign-in keys not: ' + ticks);
  ok(planFiles(good, none, 'other').rows.every((r) => !r.ticked) && planFiles(good, none, 'unknown').rows.every((r) => !r.ticked),
     'files: nothing is ticked for another stick, or one that cannot be told');
  const held = parseFiles(file(ID, [['europa.data', 'other calibration'], ['dropbear.d/ed25519', 'HOSTKEY']]));
  const diff = planFiles(good, held, 'same');
  ok(diff.rows.find((r) => r.name === 'europa.data').state === 'different' && !diff.rows.find((r) => r.name === 'europa.data').ticked
     && diff.rows.find((r) => r.name === 'dropbear.d/ed25519').state === 'same', 'files: same and different are told apart, a different one is not ticked');
  const unread = parseFiles(file(ID, [], '<!-- odi-file-skipped name=europa.data reason=unreadable -->\n'));
  ok(planFiles(good, unread, 'same').rows.find((r) => r.name === 'europa.data').state === 'different',
     'files: one the stick could not put in its backup is not called missing');
  ok(plan.kept.map(([n]) => n).join() === 'confd.auth,odi.conf,pon-steps,mystery.bin,../../etc/passwd,constructor',
     'files: the password, the switches and unknown names are never restorable: ' + plan.kept.map(([n]) => n));

  /* The real buttons. `stick` is what the stick holds; answers to the writes
     and to the questions are the test's. */
  const keep = [globalThis.fetch, globalThis.confirm, doc.createElement, globalThis.Blob, S.VALUES, S.FW];
  const log = [];
  let stick;
  let answers;
  let yes;
  let noBackup;
  doc.createElement = (t) => {
    const e = new El(t);
    if (t === 'a') e.click = () => log.push(['download', e.download]);
    return e;
  };
  globalThis.Blob = class { constructor(p) { this.parts = p; } };
  globalThis.confirm = (t) => { log.push(['ask', t]); return yes(t); };
  globalThis.fetch = async (path, opts) => {
    if (path === '/api/backup') {
      if (noBackup) return { ok: false, status: 403, text: async () => 'refused: the built-in admin:admin is in force\n' };
      const bytes = new TextEncoder().encode(stick);
      return { ok: true, status: 200, arrayBuffer: async () => bytes.buffer };
    }
    if (String(path).startsWith('/api/restore-file')) {
      const q = new URLSearchParams(path.split('?')[1]);
      log.push(['write', q.get('name'), q.get('confirm'), q.get('sha256') === hash(Buffer.from(opts.body))]);
      const a = answers[q.get('name')] || { ok: true, changed: true };
      return { ok: a.ok, status: a.ok ? 200 : 507, json: async () => a };
    }
    return keep[0](path, opts);
  };
  S.FW = { switches: {} };
  const out = doc.querySelector('#restore-out');
  const all = (n, f) => [...(f(n) ? [n] : []), ...(n.children || []).flatMap((c) => all(c, f))];
  const boxFor = (label) => all(out, (n) => n.tagName === 'label' && n.children[1] && n.children[1].textContent === label)
    .map((l) => l.children[0])[0];
  const load = async (text, values = here) => {
    log.length = 0;
    answers = {};
    noBackup = false;
    yes = () => true;
    stick = file(ID, []);
    S.VALUES = { ...keep[4], ...values };
    wireRestore();
    const bytes = new TextEncoder().encode(text);
    const fileEl = doc.querySelector('#restore-file');
    fileEl.files = [{ size: bytes.length, arrayBuffer: async () => bytes.buffer }];
    await fileEl.onchange();
    log.length = 0;
  };
  const go = () => doc.querySelector('#restore-go').onclick();
  const writes = () => log.filter(([k]) => k === 'write').map(([, n]) => n).join();
  const BACK = file(ID, SAVED);

  await load(BACK);
  ok(textOf(doc.querySelector('#restore-go')) === 'Write 3 files', 'files: the button counts the ticked files: ' + textOf(doc.querySelector('#restore-go')));
  ok(doc.querySelector('#restore-go').disabled === false && /Files/.test(textOf(out)) && /Laser calibration/.test(textOf(out))
     && !/is not the one of this stick/.test(textOf(out)), 'files: the plan lists them and the button is live');
  await go();
  const order = log.map(([k]) => k).join();
  ok(order === 'ask,download,write,write,write' && /-before-restore\.xml$/.test(log[1][1]) && /calibration/.test(log[0][1])
     && writes() === 'europa.data,dropbear.d/ed25519,confd.hosts' && log.filter(([k]) => k === 'write').every((w) => w[3])
     && log[2][2] === 'calibration' && log[3][2] === null,
  'files: asked about calibration, the copy of the stick saved before the first write, then the ticked files with their hashes: ' + order);
  ok(/written; SSH uses it after the next reboot/.test(textOf(out)), 'files: and says when each takes effect');
  ok(/given them from another one looks the same/.test(log[0][1]) && !/The backup is from this stick/.test(log[0][1]),
     'files: the calibration question does not claim the backup is of this unit');

  await load(BACK);
  for (const label of ['Laser calibration (europa.data)', 'SSH host key', 'Extra host names of this page']) {
    boxFor(label).checked = false;
    boxFor(label).onchange();
  }
  ok(doc.querySelector('#restore-go').disabled === true && textOf(doc.querySelector('#restore-go')) === 'Nothing to write',
     'files: with nothing ticked the button is off');

  await load(BACK);
  yes = (t) => !/calibration/.test(t);
  await go();
  ok(writes() === 'dropbear.d/ed25519,confd.hosts' && boxFor('Laser calibration (europa.data)').checked === false
     && /calibration is left out/.test(textOf(out)), 'files: a no to the calibration question skips only the calibration: ' + writes());
  await load(BACK, here);
  for (const label of ['SSH host key', 'Extra host names of this page']) boxFor(label).checked = false;
  yes = (t) => !/calibration/.test(t);
  await go();
  ok(writes() === '' && !log.some(([k]) => k === 'download'), 'files: with nothing else ticked, a no writes nothing and saves nothing');

  await load(BACK, { ...here, GPON_SN: 'ODIX00000009' });
  ok(/is not the one of this stick/.test(textOf(out)) && /gets a new MAC address/.test(textOf(out)),
     'files: another stick is said, and that an erased one looks like one');
  await go();
  ok(writes() === '', 'files: and nothing is written unless ticked');
  boxFor('Laser calibration (europa.data)').checked = true;
  boxFor('SSH host key').checked = true;
  log.length = 0;
  await go();
  const asks = log.filter(([k]) => k === 'ask').map(([, t]) => t);
  ok(asks.length === 2 && /another stick/.test(asks[0]) && /SSH host key/.test(asks[0]) && /ANOTHER STICK/.test(asks[1])
     && writes() === 'europa.data,dropbear.d/ed25519', 'files: a foreign key and a foreign calibration are each asked about');

  await load(file(ID, [['dropbear.d/authorized_keys', '# c\nssh-ed25519 AAAAC3NzaTAILTAIL you@laptop\n'], ['confd.hosts', 'a.example.net\n']]),
    { ...here, GPON_SN: 'ODIX00000009' });
  ok(/Keys in the backup: you@laptop \(…TAILTAIL\)/.test(textOf(out)) && /Names in the backup: a\.example\.net/.test(textOf(out)),
     'files: the row shows which keys and names it would write');
  boxFor('SSH keys that may sign in').checked = true;
  log.length = 0;
  await go();
  ok(/sign in to this stick as root/.test(log[0][1]) && !/share what tells them apart/.test(log[0][1]),
     'files: keys of another stick are asked about as what they are, a way in');

  await load(BACK);
  answers = { 'europa.data': { ok: false, error: 'not enough free space on the config partition; nothing was written' } };
  await go();
  ok(/Laser calibration \(europa.data\): not enough free space/.test(textOf(out)) && writes().split(',').length === 3
     && doc.querySelector('#restore-go').disabled === false && boxFor('Laser calibration (europa.data)').disabled !== true
     && boxFor('SSH host key').disabled === true, 'files: a refused write is shown, the others go on, and it can be tried again');

  await load(BACK);
  noBackup = true;
  yes = (t) => !/No copy/.test(t);
  await go();
  ok(writes() === '' && log.some(([k, t]) => k === 'ask' && /No copy of what the stick holds/.test(t)),
     'files: without a copy of the stick nothing is written unless the user says so');

  stick = '';
  log.length = 0;
  S.VALUES = { ...keep[4], ...here };
  wireRestore();
  noBackup = true;
  {
    const bytes = new TextEncoder().encode(BACK);
    doc.querySelector('#restore-file').files = [{ size: bytes.length, arrayBuffer: async () => bytes.buffer }];
    await doc.querySelector('#restore-file').onchange();
  }
  ok(/cannot be compared or restored now: refused/.test(textOf(out)) && !boxFor('SSH host key'),
     'files: with the backup refused, no file can be ticked');

  await load(ID + '<Value Name="NOT_A_KEY" Value="1"/>');
  ok(/1 key in the file is not in this image/.test(textOf(out)) && !/\(s\)/.test(textOf(out)), 'restore: one key is one key');

  await load(file(ID + '<Value Name="GPON_SN" Value="!"/>', SAVED), { ...here, GPON_SN: 'ODIX00000009' });
  ok(/No setting of this backup can be restored/.test(textOf(out)) && !/Nothing in this backup/.test(textOf(out)),
     'files: with files listed, what cannot be restored is said of the settings only');

  await load(BACK);
  stick = file(ID, [], '<!-- odi-file-skipped name=europa.data reason=size -->\n');
  yes = (t) => !/does not hold europa/.test(t);
  await go();
  ok(writes() === '' && log.some(([k, t]) => k === 'ask' && /does not hold europa\.data/.test(t)),
     'files: a file the copy of the stick cannot hold is not overwritten unasked');
  ok(/not encrypted: it holds passwords and keys/.test(textOf(out)), 'files: a plain copy of the stick is said to be plain');

  {
    const { encryptBackup, decryptBackup } = await import(join(root, 'web', 'crypto.js'));
    const sealed = encryptBackup(new TextEncoder().encode(BACK), 'opened-with');
    const blobs = [];
    const stub = globalThis.Blob;
    globalThis.Blob = class { constructor(p) { blobs.push(p[0]); } };
    await load(ID);
    stick = file(ID, []);
    doc.querySelector('#restore-file').files = [{ size: sealed.length, arrayBuffer: async () => sealed.slice().buffer }];
    await doc.querySelector('#restore-file').onchange();
    doc.querySelector('#restore-pass').value = 'opened-with';
    await doc.querySelector('#restore-decrypt').onclick();
    doc.querySelector('#restore-pass').value = 'typed-later';
    await go();
    const plain = blobs.length && decryptBackup(blobs[0], 'opened-with');
    ok(plain && new TextDecoder().decode(plain) === stick,
       'files: the copy of the stick has the password that opened the backup, not what the field holds later');
    globalThis.Blob = stub;
  }

  ok(/plain file holds the SSH private key/.test(readFileSync(join(root, 'web', 'index.html'), 'utf8').replace(/\s+/g, ' ')),
     'files: the plain download names the private key it gives away');

  await load(file(ID, [['omci_mib.cfg', 'm'], ['lastgood.xml_bak', 'b'], ['t540.log', 'l'], ['gpon-hold', '']],
    '<!-- odi-file-skipped name=? reason=name -->\n'));
  ok(/replaces it at each start unless you set DEBUG_MODE/.test(textOf(out))
     && /copy over SSH if you need them: lastgood\.xml_bak, t540\.log\./i.test(textOf(out))
     && /start-up switch/.test(textOf(out)) && /A file with an unusual name is not in this backup/.test(textOf(out)),
  'files: what is not restored says why, the rest in one line');

  await load(BACK.slice(0, -40));
  ok(/damaged or cut/.test(textOf(out)) && doc.querySelector('#restore-go').disabled === true, 'files: a cut backup offers nothing');

  await load(ID);
  ok(!/Files/.test(textOf(out)), 'files: an old backup shows no file list');

  S.VALUES = { ...keep[4], ...here };
  log.length = 0;
  wireRestore();
  noBackup = false;
  stick = BACK;
  {
    const bytes = new TextEncoder().encode(BACK);
    doc.querySelector('#restore-file').files = [{ size: bytes.length, arrayBuffer: async () => bytes.buffer }];
    await doc.querySelector('#restore-file').onchange();
  }
  ok(/4 files are already on the stick/.test(textOf(out)) && !boxFor('SSH host key') && !/Setup|Same/.test(textOf(out))
     && doc.querySelector('#restore-go').disabled === true, 'files: what the stick already holds is one line, with no row');

  [globalThis.fetch, globalThis.confirm, doc.createElement, globalThis.Blob, S.VALUES, S.FW] = keep;
}

/* --- one firmware partition out of a whole-flash file --------------------- */
{
  const SF = await import(join(root, 'web', 'slotfile.js'));
  const fwm = await import(join(root, 'web', 'firmware.js'));
  const { crc32 } = await import('node:zlib');
  const { createHash } = await import('node:crypto');
  const { execFileSync } = await import('node:child_process');
  const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');

  /* A made-up kernel and root filesystem in the layouts U-Boot and squashfs
     define, each ending in ff bytes that belong to it: cutting the erased
     tail must not take them. */
  const mkKernel = (name, { arch = 5, len = 3000 } = {}) => {
    const u = new Uint8Array(64 + len);
    const d = new DataView(u.buffer);
    for (let i = 64; i < u.length; i++) u[i] = i & 0x7f;
    u.fill(0xff, u.length - 7);
    d.setUint32(0, 0x27051956); d.setUint32(8, 1600000000); d.setUint32(12, len);
    d.setUint32(24, crc32(u.subarray(64)) >>> 0);
    u[28] = 5; u[29] = arch; u[30] = 2; u[31] = 3;
    for (let i = 0; i < name.length; i++) u[32 + i] = name.charCodeAt(i);
    d.setUint32(4, crc32(u.subarray(0, 64)) >>> 0);
    return u;
  };
  const mkRootfs = (used = 5000, { block = 262144 } = {}) => {
    /* The erased partition after the filesystem is part of what is cut. */
    const u = new Uint8Array(used + 300).fill(0xff);
    const d = new DataView(u.buffer);
    for (let i = 0; i < used; i++) u[i] = i & 0x3f;
    u.set([0x68, 0x73, 0x71, 0x73]);
    d.setUint32(12, block, true); d.setUint16(22, Math.log2(block), true);
    d.setUint16(28, 4, true); d.setUint16(30, 0, true);
    d.setUint32(40, used, true); d.setUint32(44, 0, true);
    u.fill(0xff, used - 5, used);
    return u;
  };
  const mkFlash = (slots) => {
    const f = new Uint8Array(SF.FLASH_BYTES).fill(0xff);
    f.fill(0x42, 0, 0x80000);
    for (const p of ['0', '1']) {
      if (!slots[p]) continue;
      f.set(slots[p][0], SF.SLOT_AT[p].kernel);
      f.set(slots[p][1], SF.SLOT_AT[p].rootfs);
    }
    return f;
  };
  const fileOf = (u, size = u.length) => ({ name: 'odi-flash-backup.bin', size,
    slice: (a, b) => { const c = u.slice(a, b); return { arrayBuffer: async () => c.buffer }; } });

  ok(SF.SLOT_AT[0].kernel === 0x80000 && SF.SLOT_AT[0].rootfs === 0x1cc000 && SF.SLOT_AT[1].kernel === 0x440000
     && SF.SLOT_AT[1].rootfs === 0x58c000 && SF.KERNEL_LEN === 0x14c000 && SF.ROOTFS_LEN === 0x274000,
     'slot file: the offsets and lengths of the flash map');
  const K0 = mkKernel('Linux Kernel Image'), R0 = mkRootfs(6000);
  const K1 = mkKernel('Linux-6.18.70', { len: 4000 }), R1 = mkRootfs(9000);
  const good = mkFlash({ 0: [K0, R0], 1: [K1, R1] });
  let s = await SF.readFlashFile(fileOf(good));
  ok(s[0].state === 'ok' && s[0].kernel === 'Linux Kernel Image' && s[1].state === 'ok' && s[1].kernel === 'Linux-6.18.70',
     'slot file: a good file, both partitions, each with its own kernel');
  ok(s[0].uImage.length === K0.length && s[1].uImage.length === K1.length,
     'slot file: the kernel member is as long as its header says, its last ff bytes kept');
  ok(s[0].rootfs.length === 6000 && s[1].rootfs.length === 9000,
     'slot file: the root filesystem keeps the ff bytes inside its size, and loses only the erased tail');
  ok(SF.flashSizeProblem(SF.FLASH_BYTES) === null && /8388608 bytes, and this one is 8388607/.test(SF.flashSizeProblem(SF.FLASH_BYTES - 1))
     && SF.flashSizeProblem(SF.FLASH_BYTES + 1) !== null, 'slot file: any other size is refused');
  const slot0 = async (k, r) => (await SF.readFlashFile(fileOf(mkFlash({ 0: [k, r] })))) [0];
  const flip = (u, at) => { const c = u.slice(); c[at] ^= 1; return c; };
  const why = async (k, r) => { const x = await slot0(k, r); return x.state + ': ' + (x.why || ''); };
  ok(/damaged: the kernel is damaged/.test(await why(flip(K0, 100), R0)), 'slot file: a changed byte in the kernel');
  ok(/damaged: the kernel header is damaged/.test(await why(flip(K0, 40), R0)), 'slot file: a changed byte in the kernel header');
  ok(/damaged: no kernel header/.test(await why(flip(K0, 0), R0)), 'slot file: no uImage magic');
  ok(/damaged: the kernel is damaged/.test(await why(K0.subarray(0, 2000), R0)), 'slot file: a kernel cut short');
  const long = K0.slice(); const ld = new DataView(long.buffer);
  ld.setUint32(12, SF.KERNEL_LEN - 63); ld.setUint32(4, 0); ld.setUint32(4, crc32(long.subarray(0, 64)) >>> 0);
  ok(/damaged: the kernel header gives a size that does not fit/.test(await why(long, R0)),
     'slot file: a kernel header giving a size past the partition');
  ok(/another board/.test(await why(mkKernel('Linux Kernel Image', { arch: 2 }), R0)), 'slot file: a kernel for another processor');
  ok(/damaged: no root filesystem/.test(await why(K0, new Uint8Array(0))), 'slot file: a kernel and an erased root filesystem');
  ok(/damaged: no root filesystem/.test(await why(K0, flip(R0, 1))), 'slot file: no squashfs magic');
  ok(/damaged: the root filesystem header is damaged/.test(await why(K0, flip(R0, 28))), 'slot file: a squashfs of another version');
  ok(/damaged: the root filesystem header is damaged/.test(await why(K0, flip(R0, 13))), 'slot file: a block size that does not match');
  const big = R0.slice(); new DataView(big.buffer).setUint32(40, SF.ROOTFS_LEN + 1, true);
  ok(/damaged: the root filesystem is larger than the partition/.test(await why(K0, big)), 'slot file: bytes_used past the partition');
  s = await SF.readFlashFile(fileOf(mkFlash({ 1: [K1, R1] })));
  ok(s[0].state === 'empty' && s[1].state === 'ok', 'slot file: an erased partition is empty, the other one still offered');

  /* The archive is one the tar of a system reads. */
  s = await SF.readFlashFile(fileOf(good));
  const tar = SF.buildTar([{ name: 'uImage', data: s[0].uImage }, { name: 'rootfs', data: s[0].rootfs }]);
  const dir = mkdtempSync(join(tmpdir(), 'slot-'));
  try {
    writeFileSync(join(dir, 't.tar'), tar);
    const list = execFileSync('tar', ['-tf', join(dir, 't.tar')]).toString().trim().split('\n').join();
    const member = (n) => execFileSync('tar', ['-xOf', join(dir, 't.tar'), n]);
    ok(list === 'uImage,rootfs' && member('uImage').equals(Buffer.from(s[0].uImage))
       && member('rootfs').equals(Buffer.from(s[0].rootfs)), 'slot file: tar lists and extracts the two members as they are');
  } finally { rmSync(dir, { recursive: true, force: true }); }

  /* The page. */
  const keepFw = API['/api/firmware'], keepFetch = globalThis.fetch, keepConfirm = globalThis.confirm;
  const keepX = globalThis.XMLHttpRequest, keepGet = fwm.followDeps.get;
  const FW = { exe: '/bin/confd', slot_restore: true, fallback: { sw_commit: '0' }, build: {},
    env: { sw_active: '0', sw_commit: '0', sw_tryactive: '2', sw_version1: 'OLD-ONE' },
    slots: { 1: { kernel: 'Linux-6.18.70', built: 1600000000 } } };
  const page = async (fw, file = fileOf(good)) => {
    API['/api/firmware'] = fw;
    await fwm.renderFirmware();
    doc.querySelector('#fr-file').files = [file];
    await fwm.chooseFlashFile();
    return textOf(doc.querySelector('#fr-out'));
  };
  const buttons = () => {
    const found = [];
    const visit = (n) => { if (n.tagName === 'button') found.push(n); (n.children || []).forEach(visit); };
    visit(doc.querySelector('#fr-out'));
    return found;
  };
  let t = await page({ ...FW, slot_restore: false });
  ok(doc.querySelector('#slot-restore').hidden === true && !buttons().length, 'restore: not offered by an image without the flasher');
  t = await page(FW);
  ok(doc.querySelector('#slot-restore').hidden === false, 'restore: offered by an image with it');
  ok(/It goes to partition 1, the one this stick is not running\. Partition 1 holds odi-oss \(.*OLD-ONE\) now, and it will be lost/.test(t),
     'restore: it says which partition is written and what is lost there');
  ok(/Partition 0 in the fileHolds the stock firmware: kernel .Linux Kernel Image., built 2020-09-13/.test(t)
     && /Partition 1 in the fileHolds odi-oss: kernel .Linux-6\.18\.70./.test(t), 'restore: and what each partition of the file holds');
  ok(buttons().length === 2 && buttons().every((b) => /Write it to partition 1/.test(textOf(b))),
     'restore: both file partitions go to the one not running, none to the running one');
  t = await page({ ...FW, env: { ...FW.env, sw_active: '1', sw_commit: '1' }, fallback: {} });
  ok(buttons().length === 2 && buttons().every((b) => /Write it to partition 0/.test(textOf(b))),
     'restore: running partition 1, both go to partition 0');
  for (const [env, fallback, re, what] of [
    [{ sw_active: '0', sw_commit: '1', sw_tryactive: '2' }, {}, /committed partition/, 'the committed target'],
    [{ sw_active: '0', sw_commit: '0', sw_tryactive: '1' }, {}, /trial of this partition is pending/, 'an armed target'],
    [{ sw_active: '0', sw_commit: '0', sw_tryactive: '2' }, { sw_commit: '1' }, /fallback copy/, 'a target the fallback copy names'],
    [{ sw_commit: '0', sw_tryactive: '2' }, {}, /cannot tell which partition it is running/, 'an unknown running partition'],
  ]) {
    t = await page({ ...FW, env, fallback });
    ok(re.test(t) && !buttons().length, `restore: no button for ${what}`);
  }
  t = await page({ ...FW, write: { state: 'running', slot: '1', rc: '', log: '' } });
  ok(/being written/.test(t) && !buttons().length, 'restore: no button while a write runs');
  /* A slow read of an earlier choice does not replace a later one. */
  await page(FW);
  let release;
  const held = new Promise((r) => { release = r; });
  const slow = fileOf(good);
  const quick = slow.slice;
  slow.slice = (a, b) => ({ arrayBuffer: async () => { await held; return quick(a, b).arrayBuffer(); } });
  doc.querySelector('#fr-file').files = [slow];
  const first = fwm.chooseFlashFile();
  doc.querySelector('#fr-file').files = [fileOf(good, 10)];
  await fwm.chooseFlashFile();
  release();
  await first;
  ok(/this one is 10/.test(textOf(doc.querySelector('#fr-out'))) && !buttons().length,
     'restore: a file chosen before another finished reading is dropped');
  t = await page(FW, fileOf(good, SF.FLASH_BYTES - 5));
  ok(/this one is 8388603/.test(t) && !buttons().length, 'restore: a file of the wrong size offers nothing');
  t = await page(FW, fileOf(mkFlash({ 0: [flip(K0, 100), R0] })));
  ok(/Damaged: the kernel is damaged/.test(t) && /Empty \(erased\)/.test(t) && !buttons().length,
     'restore: a damaged and an empty partition offer no write');

  /* A write from the page. */
  let sent = null, posted = '', asked = [], cut = false, bad = false;
  globalThis.XMLHttpRequest = class { constructor() { this.upload = {}; } open(m, u) { this.url = u; }
    send(body) {
      sent = body;
      if (cut) { this.onerror(); return; }
      const sha = bad ? '00'.repeat(32) : createHash('sha256').update(body).digest('hex');
      this.status = 200; this.responseText = JSON.stringify({ ok: true, bytes: body.length, sha256: sha }); this.onload();
    } };
  globalThis.fetch = async (path, opts) => {
    if (!(opts && opts.method === 'POST')) return keepFetch(path, opts);
    posted = String(opts.body || '');
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  };
  fwm.followDeps.get = async () => ({ write: { state: 'ok', slot: '1', rc: '', log: '' } });
  const click = async (answer) => {
    sent = null; posted = ''; asked = [];
    globalThis.confirm = (q) => { asked.push(q); return answer; };
    await buttons()[0].onclick();
    for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0));
  };
  await page(FW);
  await click(false);
  ok(asked.length === 1 && sent === null && posted === '', 'restore: nothing is sent before the question is answered yes');
  ok(/Write partition 0 of the file .* to partition 1\?/.test(asked[0]) && /Partition 1 holds odi-oss .* it will be lost/.test(asked[0])
     && /stay on the stock firmware/.test(asked[0]), 'restore: the question says what is lost and what a stock trial does');
  ok(/of the file odi-flash-backup\.bin to partition 1/.test(asked[0]) && /root filesystem have no checksum/.test(asked[0])
     && !/only copy of the stock/.test(asked[0]),
     'restore: it names the file and what is not checked, and claims no stock copy over odi-oss');
  /* Partition 1 changed since the page was drawn: the question says what is
     there now. */
  await page(FW);
  API['/api/firmware'] = { ...FW, slots: { 1: { kernel: 'Linux Kernel Image', built: 1600000000 } } };
  await click(false);
  ok(/Partition 1 holds the stock firmware/.test(asked[0]) && /only copy of the stock firmware/.test(asked[0]),
     'restore: over a stock partition it says the only copy may be lost, from a fresh read');
  await page(FW);
  API['/api/firmware'] = { ...FW, env: { ...FW.env, sw_commit: '1' } };
  await click(true);
  ok(!asked.length && sent === null && /committed partition/.test(textOf(doc.querySelector('#fr-out'))),
     'restore: a target refused since the page was drawn is not asked about');
  await page(FW);
  await click(true);
  const q = new URLSearchParams(posted);
  ok(q.get('action') === 'write' && q.get('partition') === '1' && q.get('image') === 'slot'
     && q.get('sha256') === createHash('sha256').update(sent).digest('hex') && ![...q.keys()].includes('source'),
     'restore: the write names the inactive partition and the hash of what was sent');
  ok(sent.length === tar.length && Buffer.from(sent).equals(Buffer.from(tar)), 'restore: only that partition of the file is sent');
  await page(FW);
  cut = true;
  await click(true);
  ok(posted === '' && /The upload did not complete/.test(textOf(doc.querySelector('#fwout'))),
     'restore: a cut upload writes nothing');
  ok(buttons().length === 2 && buttons().every((b) => !b.disabled), 'restore: and the buttons are given back');
  let during = null;
  const Cut = globalThis.XMLHttpRequest;
  globalThis.XMLHttpRequest = class extends Cut { send(b) { during = buttons().map((x) => x.disabled); super.send(b); } };
  await page(FW);
  await click(true);
  globalThis.XMLHttpRequest = Cut;
  ok(during && during.length === 2 && during.every(Boolean), 'restore: no second write can be started during the upload');
  cut = false; bad = true;
  await page(FW);
  await click(true);
  ok(posted === '' && /not what this page sent/.test(textOf(doc.querySelector('#fwout'))),
     'restore: an upload that arrived changed is not written');
  globalThis.XMLHttpRequest = keepX; globalThis.fetch = keepFetch; globalThis.confirm = keepConfirm;
  fwm.followDeps.get = keepGet;

  /* A restore upload replaces the file of an earlier upload on the stick. */
  globalThis.XMLHttpRequest = class { constructor() { this.upload = {}; } open() {}
    send(body) { this.status = 200; this.responseText = JSON.stringify({ ok: true, bytes: body.length,
      sha256: createHash('sha256').update(body).digest('hex') }); this.onload(); } };
  globalThis.fetch = async (path, opts) => (opts && opts.method === 'POST'
    ? { ok: true, status: 200, json: async () => ({ ok: false, error: 'refused' }) } : keepFetch(path, opts));
  const offered = () => /Write the uploaded image here/.test(textOf(doc.querySelector('#parts')));
  await page(FW);
  fwm.sendImage(Object.assign(new Uint8Array(1024), { name: 'i.tar' }), doc.querySelector('#fw-upload-out'));
  await fwm.renderFirmware();
  const before = offered();
  await page(FW);
  globalThis.confirm = () => true;
  await buttons()[0].onclick();
  await fwm.renderFirmware();
  ok(before && !offered(), 'restore: the card no longer offers to write the replaced upload');
  globalThis.XMLHttpRequest = keepX; globalThis.fetch = keepFetch; globalThis.confirm = keepConfirm;

  /* The Try question of a partition holding the stock firmware. */
  const stockFW = { ...FW, env: { sw_active: '0', sw_commit: '0', sw_tryactive: '2' },
    slots: { 1: { kernel: 'Linux Kernel Image', built: 1600000000 } } };
  API['/api/firmware'] = stockFW;
  await fwm.renderFirmware();
  const find = (n, pred) => (pred(n) ? n : (n.children || []).reduce((a, c) => a || find(c, pred), null));
  let tq = '';
  globalThis.confirm = (x) => { tq = x; return false; };
  await find(doc.querySelector('#parts'), (n) => n.tagName === 'button' && /Try partition 1/.test(textOf(n))).onclick();
  globalThis.confirm = keepConfirm;
  ok(/returns to partition 0/.test(tq) && /stay on the stock firmware/.test(tq),
     'try: a stock partition says that a good stock boot stays');
  API['/api/firmware'] = keepFw;
}

/* --- ODI_OWN_LINE: the own copy of the line keys ------------------------- */
{
  const { S, EDITS, ownKnown } = await import(join(root, 'web', 'state.js'));
  const { renderAll } = await import(join(root, 'web', 'config.js'));
  const { save, refreshSaveBar, followUp } = await import(join(root, 'web', 'save.js'));
  const { classify, renderPlan, parseBackup, applyAndRefresh, wireRestore } = await import(join(root, 'web', 'restore.js'));
  const keep = { values: { ...S.VALUES }, fw: S.FW, fetch: globalThis.fetch, ask: API['/api/values'] };
  const line = { ODI_OWN_LINE: '0', VLAN_CFG_TYPE: '1', VLAN_MANU_MODE: '1', VLAN_MANU_TAG_VID: '35',
    VLAN_MANU_TAG_PRI: '0', OMCC_VER: '128', VLAN_MANU_OUTER_VID: '', SVLAN_TPID_8100: '0' };
  const set = (more, sw = false) => {
    EDITS.clear();
    S.VLAN_PICK = null;
    S.VALUES = { ...keep.values, ...line, ...more };
    S.FW = { ...keep.fw, own_line: true, switches: { 'omci-identity.on': sw } };
    renderAll();
  };
  const find = (n, f, out = []) => { if (f(n)) out.push(n); (n.children || []).forEach((c) => find(c, f, out)); return out; };
  const rowOf = (name) => ['#set-vlan', '#set-identity', '#set-expert'].flatMap((h) => find(doc.querySelector(h), (n) => n.dataset && n.dataset.name === name))[0];
  const badge = (name) => find(rowOf(name), (n) => n.classList && n.classList.contains('cost')).map((n) => n.className.match(/cost-(\w+)/)[1]).join();

  set({});
  ok(rowOf('ODI_OWN_LINE') && /also reaches the stock firmware/.test(textOf(rowOf('ODI_OWN_LINE'))), 'own line: the switch is on Config, VLAN and says what off means');
  ok(badge('ODI_OWN_LINE') === 'live', 'own line: turning it on costs nothing');
  ok(!/for this firmware only/.test(textOf(rowOf('OMCC_VER'))), 'own line off: the OMCC version says nothing');
  set({ ODI_OWN_LINE: '1' }, true);
  ok(badge('ODI_OWN_LINE') === 'internet', 'own line: turning it off can drop the line while the identity switch is on');
  ok(/brings the shared values back/.test(textOf(rowOf('ODI_OWN_LINE'))) && /cannot show/.test(textOf(rowOf('ODI_OWN_LINE'))), 'own line on: says what turning it off does');
  ok(/for this firmware only/.test(textOf(rowOf('OMCC_VER'))), 'own line on: the OMCC version says it is this firmware own');
  ok(find(rowOf('OMCC_VER'), (n) => n.tagName === 'a').some((a) => a.href === '#config/vlan/ODI_OWN_LINE'),
     'own line on: the OMCC version links to the switch');
  for (const [sw, cls] of [[true, 'cost-internet'], [false, 'cost-live']]) {
    set({ ODI_OWN_LINE: '1' }, sw);
    EDITS.set('ODI_OWN_LINE', '0');
    refreshSaveBar();
    ok(find(doc.querySelector('#saveclasses'), (n) => n.classList && n.classList.contains(cls)).length === 1,
       'own line: the save bar counts turning it off as ' + cls);
  }
  set({ ODI_OWN_LINE: '1' }, false);
  ok(badge('ODI_OWN_LINE') === 'live', 'own line: with the identity switch off, turning it off rebuilds in place');
  set({ ODI_OWN_LINE: undefined });
  delete S.VALUES.ODI_OWN_LINE;
  S.FW = { ...keep.fw, own_line: false };
  renderAll();
  ok(!ownKnown() && !rowOf('ODI_OWN_LINE'), 'own line: an image without the key shows no switch');

  /* Save, against a stick that records what it is sent. */
  const sent = [];
  let refuse = false;
  let lost = false;
  const answerFor = (body) => {
    const p = [...new URLSearchParams(body)].filter(([k]) => k !== '_confirm');
    for (const [k, v] of p) if (!(refuse && k === 'ODI_OWN_LINE')) API['/api/values'] = { ...API['/api/values'], [k]: v };
    return { results: p.map(([name, value]) => (refuse && name === 'ODI_OWN_LINE' ? { name, ok: false, error: 'busy' } : { name, ok: true, value })),
      needs: p.some(([k, v]) => k === 'ODI_OWN_LINE' && v !== '1') || p.some(([k]) => k.startsWith('VLAN') || k === 'OMCC_VER') ? ['omci'] : [] };
  };
  globalThis.fetch = async (path, opts) => {
    if (opts && opts.method === 'POST') {
      sent.push(`${String(path)} ${opts.body}`);
      if (lost && !String(opts.body).startsWith('ODI_OWN_LINE=')) throw new Error('No answer');
      const j = String(path) === '/api/config' ? answerFor(opts.body) : { ok: true, output: '' };
      return { ok: true, status: 200, json: async () => j };
    }
    return keep.fetch(path, opts);
  };
  const asked = [];
  const keptConfirm = globalThis.confirm;
  globalThis.confirm = (t) => { asked.push(t); return true; };
  const run = async (values, edits, sw = false) => {
    sent.length = 0;
    asked.length = 0;
    set(values, sw);
    API['/api/values'] = { ...S.VALUES };
    doc.querySelector('#saveout').textContent = '';
    for (const [k, v] of edits) EDITS.set(k, v);
    refreshSaveBar();
    await save();
    return textOf(doc.querySelector('#saveout'));
  };

  await run({}, [['VLAN_MANU_TAG_VID', '40'], ['ODI_OWN_LINE', '1']]);
  const posts = () => sent.filter((s) => s.startsWith('/api/config')).map((s) => s.replace('&_confirm=identity', ''));
  ok(posts().join(' | ') === '/api/config ODI_OWN_LINE=1 | /api/config VLAN_MANU_TAG_VID=40', 'own line: on is written first, alone: ' + posts().join(' | '));
  refuse = true;
  await run({}, [['VLAN_MANU_TAG_VID', '40'], ['ODI_OWN_LINE', '1']]);
  ok(posts().length === 1 && EDITS.has('VLAN_MANU_TAG_VID'), 'own line: refused, the VLAN ID is not sent to the shared store');
  ok(/not written, as the setting before it was not/.test(textOf(doc.querySelector('#saveout'))), 'own line: refused, the values left are named');
  refuse = false;
  lost = true;
  const half = await run({}, [['VLAN_MANU_TAG_VID', '40'], ['ODI_OWN_LINE', '1']]);
  ok(/ODI_OWN_LINE = 1/.test(half) && /may not be written/.test(half) && S.VALUES.ODI_OWN_LINE === '1'
     && !EDITS.has('ODI_OWN_LINE') && EDITS.has('VLAN_MANU_TAG_VID'), 'own line: the second write unanswered, the switch is still reported as saved: ' + half);
  lost = false;
  let out = await run({ ODI_OWN_LINE: '1' }, [['ODI_OWN_LINE', '0'], ['VLAN_MANU_TAG_VID', '40']]);
  ok(!sent.length && /Not saved/.test(out) && EDITS.size === 2, 'own line: off together with a VLAN edit writes nothing and says why');
  out = await run({ ODI_OWN_LINE: '1' }, [['ODI_OWN_LINE', '0']], true);
  ok(/cannot show what they are/.test(asked[0] || ''), 'own line: off asks first');
  ok(!sent.some((s) => s.startsWith('/api/apply')) && /Apply now/.test(out), 'own line: off with the identity switch on waits for Apply now: ' + sent.join(' | '));
  ok(S.VALUES.ODI_OWN_LINE === '0', 'own line: the values are read again after the save');
  await run({ ODI_OWN_LINE: '1' }, [['ODI_OWN_LINE', '0']], false);
  ok(sent.some((s) => s === '/api/apply what=omci-live'), 'own line: off with the identity switch off is applied in place: ' + sent.join(' | '));

  out = await run({}, [['ODI_OWN_LINE', '1'], ['OMCC_VER', '160']], true);
  ok(/Apply now/.test(out) && !/shared values take effect/.test(out), 'own line: on with a new OMCC version does not speak of shared values: ' + out);
  out = await run({ ODI_OWN_LINE: '1' }, [['ODI_OWN_LINE', '0']], true);
  ok(/shared values take effect/.test(out), 'own line: off says when the shared values take effect');

  /* Restore. */
  const file = (o) => parseBackup(Object.entries(o).map(([k, v]) => `<Value Name="${k}" Value="${v}"/>`).join('\n'));
  const five = { VLAN_CFG_TYPE: '1', VLAN_MANU_MODE: '1', VLAN_MANU_TAG_VID: '35', VLAN_MANU_TAG_PRI: '0', OMCC_VER: '128' };
  set({ ODI_OWN_LINE: '1' });
  let plan = classify(file({ ...five, ODI_OWN_LINE: '0' }));
  ok(Object.keys(five).every((k) => plan.change.some(([n]) => n === k)), 'restore: a file that turns it off writes all five, equal or not');
  const note = doc.createElement('div');
  renderPlan(plan, note);
  ok(/turns "Keep separate/.test(textOf(note)), 'restore: and says so');
  ok(/stock firmware gets them too/.test(textOf(note)), 'restore: and that the stock firmware gets the values of the file');
  ok(!/gets them too/.test(classify(file({ ODI_OWN_LINE: '0' })).notes.join()), 'restore: no such line for a file without those values');
  plan = classify(file({ ...five, VLAN_MANU_TAG_VID: '40' }));
  ok(plan.change.map(([k]) => k).join() === 'VLAN_MANU_TAG_VID' && /for this firmware only/.test(plan.notes.join()), 'restore: a file without the switch writes into the own copy');
  set({});
  delete S.VALUES.ODI_OWN_LINE;
  ok(/does not hold them/.test(classify(file({ ...five, ODI_OWN_LINE: '1' })).notes.join()),
     'restore: turning it on says the file does not hold the stock values');
  {
    const bytes = new TextEncoder().encode('<Value Name="ODI_OWN_LINE" Value="1"/>');
    API['/api/values'] = { ...S.VALUES };
    wireRestore();
    const fileEl = doc.querySelector('#restore-file');
    fileEl.files = [{ size: bytes.length, arrayBuffer: async () => bytes.buffer }];
    await fileEl.onchange();
    await doc.querySelector('#restore-go').onclick();
    const said = textOf(doc.querySelector('#restore-out'));
    ok(/Nothing to apply, read each time they are used: ODI_OWN_LINE/.test(said) && !/next reboot/.test(said),
       'restore: turned on, there is nothing to apply: ' + said);
  }
  set({});
  delete S.VALUES.ODI_OWN_LINE;
  ok(!classify(file({ ODI_OWN_LINE: '0' })).change.length, 'restore: off and never set are the same');
  sent.length = 0;
  API['/api/values'] = { ...S.VALUES };
  await applyAndRefresh([['VLAN_MANU_TAG_VID', '40'], ['ODI_OWN_LINE', '1']]);
  ok(posts().join(' | ') === '/api/config ODI_OWN_LINE=1 | /api/config VLAN_MANU_TAG_VID=40', 'restore: the switch goes first, alone: ' + posts().join(' | '));
  refuse = true;
  sent.length = 0;
  const got = await applyAndRefresh([['VLAN_MANU_TAG_VID', '40'], ['ODI_OWN_LINE', '1']]);
  ok(posts().length === 1 && got.results.filter((r) => !r.ok).length === 2, 'restore: refused, nothing else is written');
  S.FW = { ...keep.fw, own_line: false };
  set({});
  delete S.VALUES.ODI_OWN_LINE;
  S.FW = { ...keep.fw, own_line: false };
  plan = classify(file({ ...five, ODI_OWN_LINE: '1' }));
  ok(!plan.change.some(([k]) => k === 'ODI_OWN_LINE') && plan.invalid.some(([k]) => k === 'ODI_OWN_LINE')
     && /reach the stock firmware/.test(plan.notes.join()), 'restore: an image without it is not sent the switch, and the reach is said');

  globalThis.fetch = keep.fetch;
  globalThis.confirm = keptConfirm;
  API['/api/values'] = keep.ask;
  EDITS.clear();
  S.VLAN_PICK = null;
  S.VALUES = keep.values;
  S.FW = keep.fw;
}

/* --- Help: links only, from one table, and nothing asked of GitHub --------- */
{
  const T = await import(join(root, 'web', 'tools.js'));
  const { lastCheck } = await import(join(root, 'web', 'status.js'));
  const read = (f) => readFileSync(join(root, 'web', f), 'utf8');
  const repo = 'https://github.com/AndreZiviani/odi-oss';
  const all = [...(T.HELP_READ || []), ...(T.HELP_ASK || [])];
  const urls = all.map((l) => l[2]);
  ok(all.length === 13 && new Set(urls).size === urls.length
     && all.every(([name, line, url]) => name && /[.?]$/.test(line) && url.startsWith(repo + '/')), 'help: one table of links, each with a name and a line');
  const docs = (T.HELP_READ || []).map((l) => l[2]);
  ok(docs.length === 10 && docs.every((u) => /\/blob\/main\/docs\/(guide\/[a-z-]+|DIAGNOSTICS)\.md$/.test(u)) && docs.includes(T.BUNDLE_DOC),
     'help: what to read is a page under docs/, the bundle page included');
  ok((T.HELP_ASK || []).map((l) => l[2].slice(repo.length)).join(' ') === '/issues/new?template=bug.yml /discussions/new?category=q-a /discussions/new?category=ideas',
     'help: the bug form, a question and an idea');
  /* With a checkout of odi-oss, every page must be in it. */
  const oss = process.env.ODI_OSS;
  if (oss) {
    const missing = docs.map((u) => u.split('/blob/main/')[1]).filter((p) => !existsSync(join(oss, p)));
    ok(missing.length === 0, 'help: every linked page is in ' + oss + (missing.length ? ', missing ' + missing.join(' ') : ''));
  }

  const keepFetch = globalThis.fetch;
  const keepFw = S.FW;
  let asked = 0;
  globalThis.fetch = async () => { asked++; throw new Error('no request expected'); };
  S.FW = null;
  T.renderHelp?.();
  T.renderHelp?.();
  const links = (id) => doc.querySelector(id).children.map((li) => li.children[0]);
  const drawn = [...links('#help-read'), ...links('#help-ask')];
  ok(drawn.length === 13 && drawn.every((a) => a.target === '_blank' && a.rel === 'noreferrer noopener'),
     'help: drawn once, each in a new tab with no referrer');
  ok(asked === 0, 'help: nothing is fetched to draw it');
  /* The versions arrive after the page opened: the bug form is filled when reached for. */
  const bug = links('#help-ask')[0];
  ok(bug && bug.href === T.HELP_ASK[0][2], 'help: with nothing known the bug form opens empty');
  S.FW = { build: { image: 'v1.24.0' } };
  bug?.onpointerdown();
  ok(bug && bug.href === T.reportUrl(S.FW.build, lastCheck()) && new URL(bug.href).searchParams.get('version') === 'v1.24.0' && bug.onfocus === bug.onpointerdown,
     'help: the bug form is filled the way the bundle dialog fills it');
  /* The button of this view builds the bundle, and is the one held meanwhile. */
  const button = doc.querySelector('#help-diag');
  let got = null;
  globalThis.fetch = async (url) => {
    got = got || [url, button.disabled];
    return { ok: false, status: 501, json: async () => ({ error: 'no script' }) };
  };
  doc.querySelector('#diag-out').textContent = '';
  button.onclick?.();
  await new Promise((r) => setTimeout(r, 20));
  ok(got && got[0] === '/api/diag' && got[1] === true && button.disabled === false, 'help: its button builds the diagnostics bundle');
  ok(doc.querySelector('#help-out').textContent.includes('no script') && doc.querySelector('#diag-out').textContent === '',
     'help: the answer stays on this view, not on Logs & tools');
  globalThis.fetch = keepFetch;
  S.FW = keepFw;

  /* app.js is loaded by now: both entries start the view at the top. */
  const keepScroll = globalThis.scrollTo;
  const scrolled = [];
  globalThis.scrollTo = (...a) => scrolled.push(a.join());
  for (const sel of ['#help-open', '.help-link']) {
    doc.querySelector(sel).onclick?.({});
    doc.querySelector(sel).onclick?.({ ctrlKey: true });
  }
  ok(scrolled.join(' ') === '0,0 0,0', 'help: the entries open it at the top, a new tab leaves the page where it is');
  globalThis.scrollTo = keepScroll;

  const html = read('index.html');
  ok(/<a id="help-open" class="button quiet" href="#system\/help">Help<\/a>/.test(html) && /id="s-help"[^>]*data-sub="help"/.test(html)
     && /<a class="help-link" href="#system\/help">Help<\/a>\s*<\/footer>/.test(html), 'help: reached from the header, its subtab and the foot');
  ok(/links open on GitHub, so they need internet/.test(html), 'help: says the links need internet');
  ok(/@media \(max-width: 1079px\) \{\s*\.top-end \{ gap: 2px; \}\s*\.top-end \.quiet \{ padding-inline: 6px; \}/.test(read('style.css')),
     'help: the header words sit closer below 1080px, so that Help adds no row');
  ok(/'system\/help': \(\) => renderHelp\(\),/.test(read('app.js')), 'help: drawn when shown');
  ok(html.indexOf('id="help-open"') < html.indexOf('id="setup-open"') && html.indexOf('id="setup-open"') < html.indexOf('id="helptoggle"'),
    'help: Setup stands between the word Help and the ? of the full help');
  ok(/body\.pwgate #help-open, body\.pwgate \.help-link/.test(read('style.css')), 'help: no entry while the password is to be set');
  ok(['index.html', 'login.html'].every((f) => read(f).includes(`<a href="${repo}" target="_blank" rel="noopener noreferrer">`)),
     'help: the foot link to the project sends no referrer either');
}

/* --- simple mode: the mode switch and Home -------------------------------- */
{
  const H = await import(join(root, 'web', 'home.js'));
  const St = await import(join(root, 'web', 'status.js'));
  const { linkCheck } = await import(join(root, 'web', 'linkcheck.js'));
  const read = (f) => readFileSync(join(root, 'web', f), 'utf8');
  const html = read('index.html');
  const q = (sel) => doc.querySelector(sel);
  const said = (sel) => textOf(q(sel));
  const keep = { ls: globalThis.localStorage, hash: location.hash, fw: S.FW };
  const store = new Map();
  const working = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)) };
  const blocked = { getItem: () => { throw new Error('blocked'); }, setItem: () => { throw new Error('blocked'); } };

  /* The script of the head, run on its own: the mode before first paint. */
  const script = /<script>(var m="simple"[^<]*)<\/script>/.exec(html.slice(0, html.indexOf('style.css')));
  ok(!!script, 'mode: a script in the head sets it before the stylesheet');
  const early = (hash, storage) => {
    const document = { documentElement: { dataset: {} } };
    new Function('localStorage', 'location', 'document', script[1])(storage, { hash }, document);
    return document.documentElement.dataset.mode;
  };
  const adv = { getItem: () => 'advanced' };
  ok(early('', working) === 'simple' && early('', adv) === 'advanced' && early('', blocked) === 'simple' && early('', undefined) === 'simple',
     'mode: simple for everyone until chosen otherwise, also without storage');
  ok(['#config/vlan', '#config/LOID', '#omci/mib', '#status', '#system', '#firmware', '#admin'].every((h) => early(h, working) === 'advanced'),
     'mode: an address of Advanced paints Advanced');
  ok(['#home', '#settings', '#maintenance'].every((h) => early(h, adv) === 'simple') && early('#nothing', adv) === 'advanced' && early('#nothing', working) === 'simple',
     'mode: an address of simple mode paints it, an unknown one follows the choice');

  /* The routes of the running page. */
  globalThis.localStorage = working;
  H.chooseMode('simple');
  store.clear();
  S.FW = { defaultauth: false, authsaved: true, running: 'v1.2.3', switches: {} };
  const at = (hash) => { location.hash = hash; for (const f of routed) f(); return doc.documentElement.dataset.mode; };
  ok(H.resolveHash('') === 'home' && at('') === 'simple', 'mode: a plain address is Home');
  ok(['#config/vlan', '#config/line', '#omci/mib', '#tools', '#status', '#system/help'].every((h) => at(h) === 'advanced')
     && !store.has(H.MODE_KEY) && H.chosenMode() === 'simple', 'mode: a link into Advanced opens it there and keeps the choice');
  ok(at('') === 'simple' && at('#settings') === 'simple' && at('#maintenance') === 'simple', 'mode: Back to a plain address is simple again');
  at('#home');
  ok(q('#chip-open').getAttribute('href') === '#home' && said('#chip-open') === 'Show on Home', 'mode: the chip bar leads to Home');
  ok(/:root\[data-mode="simple"\] \.linepill[ ,{]/.test(read('style.css')), 'mode: no pill with an ONU state in simple mode');
  at('#config/line');
  ok(q('#chip-open').getAttribute('href') === '#status' && said('#chip-open') === 'Show on Status', 'mode: and to Status in Advanced, as before');

  const replaced = [];
  globalThis.history = { replaceState: (a, b, url) => { replaced.push(url); } };
  at('');
  q('#modetoggle').onclick();
  ok(location.hash === 'status' && store.get(H.MODE_KEY) === 'advanced' && replaced.join() === '#home',
     'switch: to Advanced, remembered, and the plain address named first for Back');
  ok(at('') === 'advanced' && H.resolveHash('') === 'status', 'switch: a plain address follows the choice');
  at('#config/vlan');
  q('#modetoggle').onclick();
  ok(location.hash === 'settings' && store.get(H.MODE_KEY) === 'simple' && replaced.length === 1, 'switch: back to the simple page that answers to the view');
  delete globalThis.history;
  globalThis.localStorage = blocked;
  at('#home');
  let threw = false;
  try { q('#modetoggle').onclick(); at(''); } catch (e) { threw = true; }
  ok(!threw && doc.documentElement.dataset.mode === 'advanced', 'switch: works for the page with storage blocked');
  delete globalThis.localStorage;
  try { H.chooseMode('simple'); at('#home'); q('#modetoggle').onclick(); } catch (e) { threw = true; }
  ok(!threw && H.chosenMode() === 'advanced', 'switch: and without storage at all');
  H.chooseMode('simple');

  /* The password gate holds in both modes, and the address is kept. */
  S.FW = { defaultauth: true, authsaved: false };
  ok(at('#home') === 'advanced' && doc.body.classList.contains('pwgate') && location.hash === '#home',
     'gate: the password step, whatever the mode');
  S.FW = { defaultauth: false, authsaved: true, running: 'v1.2.3', switches: {} };
  ok(at('#home') === 'simple' && !doc.body.classList.contains('pwgate'), 'gate: and Home after it');

  /* Home says what the link check found, and no internal words. */
  const INTERNAL = /\b(OLT|OMCI|OMCC|MIB|GEM|ONU|ONU-ID|Alloc-IDs?|O[1-7]|LOS|LOF|VEIP|[Pp]rovider|ranging|omcid|syslog|GPON_\w+)\b/;
  const base = { state: 'O5', los: false, rx: -18, onuId: 1, alloc: 1, stalled: false, omci: { mibSync: 5, resets: null, asks: { unknown: 0, refused: 0 } },
    gem: 2, traffic: { in: 1, out: 1 }, idle: 0, way: 'both' };
  const draw = (f) => { St.renderLinkCheck(linkCheck({ ...base, ...f })); return [said('#home-head'), said('#home-do')]; };
  let [head, line] = draw({});
  ok(head === 'The line is up' && line === 'Traffic passes both ways.' && q('#home-answer').classList.contains('good') && q('#home-help').hidden === true,
     'home: connected');
  [head, line] = draw({ state: 'O3', onuId: null });
  ok(head === 'Connecting to your ISP' && line === 'Wait a moment.' && q('#home-answer').classList.contains('warn'), 'home: registering');
  [head, line] = draw({ state: 'O1', los: true, rx: -40 });
  ok(head === 'No usable light on the fibre' && /^Check that the fibre is in the right port/.test(line) && q('#home-help').hidden === false,
     'home: no light');
  [head, line] = draw({ rx: -28.5 });
  ok(head === 'The line is up, but the light is weak' && /^Clean the connectors/.test(line), 'home: weak light');
  draw({ state: 'O7', o7Held: true });
  ok((q('#home-links').children || []).map((a) => a.attrs.href).join() === '#config/line/GPON_KEEP_DISABLE',
     'home: a kept disable links to the setting that keeps it: ' + (q('#home-links').children || []).map((a) => a.attrs.href).join());
  [head, line] = draw({ state: 'O7' });
  ok(head === 'Your ISP switched the connection off' && /ask them why/.test(line), 'home: refused by the provider');
  [head, line] = draw({ state: 'O3', onuId: null, safe: true });
  ok(head === 'Safe mode, the fibre is off' && /bar at the top/.test(line), 'home: fibre off in safe mode');
  [head, line] = draw({ state: 'O3', onuId: null, stalled: true, ranged: false });
  ok(line === 'Check the serial number with your ISP.' && textOf(q('#home-links')) === 'Line settings'
     && q('#home-links').children[0].getAttribute('href') === '#settings/line', 'home: a fault links to where it is set');
  H.homeLine('x', ['config/line', 'config/identity']);
  ok(q('#home-links').children.length === 1, 'home: one link for what is on one page');
  H.homeLine('x', ['config/vlan']);
  ok(q('#home-links').children[0].getAttribute('href') === '#settings/vlan', 'home: the VLAN link opens its subtab');
  H.homeLine('x', ['system/logs']);
  ok(q('#home-links').children[0].getAttribute('href') === '#system/logs', 'home: a changed link changes its address too');
  H.homeLine('A setting in Advanced has to be turned on.', ['config/identity']);
  ok(q('#home-links').children[0].getAttribute('href') === '#config/identity', 'home: a setting of Advanced is linked there');
  [head, line] = draw({ traffic: { in: 0, out: 0 }, way: 'in', idle: 9 });
  ok(/normal while the router is off/.test(line) && /If it is on, check/.test(line), 'home: a quiet line keeps both sentences');

  /* Every finding the check can give, in plain words. */
  const AXES = { state: ['O1', 'O2', 'O3', 'O4', 'O5', 'O6', 'O7'], los: [false, true], rx: [-18, -29, -5, null],
    stalled: [false, true], ranged: [false, true, undefined], pw: [null, { asked: 0, sent: 0 }],
    drops: [null, { n: 3, ms: 100, loop: true }, { n: 3, ms: 9000, loop: true }], noGrants: [false, true], settled: [false, true], identity: [false],
    trial: ['', 'applying'], o7Held: [false, true] };
  const OK_AXES = { omci: [null, base.omci, { mibSync: 0, resets: { olt: 0, local: 0, recent: 0 } }, { mibSync: 0, resets: { olt: 2, local: 0, recent: 0 } },
    { mibSync: 3, resets: { olt: 5, recent: 5, loop: true, windowS: 600 } }], gem: [undefined, 0, 2], stalled: [false, true], identity: [false],
    way: ['both', 'in', 'quiet', 'unanswered', 'measuring'], traffic: [undefined, null, { in: 0, out: 0 }], idle: [9], held: [false, true],
    refused: [0, 1], dead: [null, { why: 'port', veip: true, to: [1], have: [] }, { why: 'port', veip: false, to: [1], have: [] }, { why: 'priority', pri: 2 }] };
  const bad = new Set();
  let cases = 0;
  const walk = (axes, f) => {
    const [k, ...more] = Object.keys(axes);
    if (!k) {
      cases++;
      const v = draw(f).join(' | ');
      if (INTERNAL.test(v) || !said('#home-do')) bad.add(v);
      if ([...q('#home-links').children].some((a) => !textOf(a))) bad.add('a link with no name: ' + v);
      return;
    }
    const { [k]: values, ...tail } = axes;
    for (const x of values) walk(tail, { ...f, [k]: x });
  };
  walk(AXES, {});
  walk(OK_AXES, {});
  ok(cases > 1000 && bad.size === 0, 'home: every finding has a line, in plain words: ' + [...bad].slice(0, 5).join(' / '));

  /* The figures of one status poll. */
  const raw = (rx, tx) => `RTK.0> pon get transceiver rx-power\n  Rx Power : ${rx} dBm\nRTK.0> pon get transceiver tx-power\n  Tx Power : ${tx} dBm\nRTK.0> gpon get onu-state\n  Operation State(O5)\n`;
  St.renderStatus(raw('-18.42', '2.15'), { celsius: 55.2 }, { uptime: '3660' });
  ok(/Signal from your ISP/.test(said('#home-rx')) && /Good/.test(said('#home-rx')) && said('#home-rx').includes('−18.42') && !/Class|window|sensitivity/.test(said('#home-rx')),
     'home: the receive bar, in plain words');
  ok(said('#home-tx') === '2.15 dBm' && said('#home-temp') === '55.2 °C' && said('#home-up') === '1 h 1 min' && q('#home-los').hidden === true,
     'home: sent power, temperature and time up');
  ok(/Receive/.test(said('#rx')) && /In window/.test(said('#rx')), 'home: the meter of Status is as before');
  St.renderStatus(raw('-18.42', '8.20') + 'RTK.0> gpon get alarm-status\n  LOS Alarm : raised\n', undefined, undefined);
  ok(/out of range/.test(said('#home-tx')) && q('#home-tx').className === 'bad' && said('#home-temp') === 'Not reported by this firmware'
     && said('#home-up') === 'Not reported by this firmware' && q('#home-los').hidden === false, 'home: an older image, and a lost signal said');

  St.renderRouterSay('set VLAN 14.', true);
  ok(said('#home-router') === 'Set VLAN 14.', 'home: what to set on the router');
  St.renderRouterSay('', true);
  const unknown = said('#home-router');
  St.renderRouterSay('', false);
  ok(/Your ISP can tell you/.test(unknown) && /once the connection is set up/.test(said('#home-router')), 'home: and what is said when that is not known');

  St.markFresh(1000);
  draw({});
  St.markFailed(2000);
  ok(said('#home-head') === 'No answer from the stick' && /has power/.test(said('#home-do')) && q('#home-head').getAttribute('aria-live') === 'off'
     && /does not answer/.test(said('#home-router')), 'home: no answer from the stick');
  St.markFresh(3000);
  draw({});
  ok(said('#home-head') === 'The line is up' && q('#home-head').getAttribute('aria-live') === 'polite', 'home: and back');

  H.homeNews({ on: true, release: true, tag: 'v9.0.0' });
  const news = [said('#home-new'), q('#home-new').children[0].getAttribute('href')].join(' ');
  H.homeNews({ on: true, release: true, tag: '' });
  const none = said('#home-new');
  H.homeNews({ on: false, release: true, tag: 'v9.0.0' });
  ok(news === 'v9.0.0 is available #system/firmware' && none === 'None known' && /turned|is off/.test(said('#home-new')), 'home: whether a newer release is known');
  at('#home');
  ok(said('#home-fw') === 'v1.2.3', 'home: the firmware version');

  /* The mark beside the headline: a sign as well as a colour. */
  const css = read('style.css');
  const sign = (sel) => (new RegExp(sel + '::before \\{[^}]*content: "([^"]+)"').exec(css) || [])[1];
  const signs = ['#home-head', '\\.good #home-head', '\\.warn #home-head', '\\.bad #home-head'].map(sign);
  ok(signs.every(Boolean) && new Set(signs).size === 4, 'home: four states of the mark, each with its own sign: ' + signs.join(' '));

  /* Several VLANs: one instruction, the rest behind More. */
  const LONG = 'set the VLAN your ISP gave you for the internet. This line has services on VLAN 200 and VLAN 300. If your ISP gave you VLAN 110 or none, set no VLAN: the stick adds the tag.';
  const more = () => q('#home-router-more').hidden === false;
  St.renderRouterSay(LONG, true);
  ok(said('#home-router') === 'Set the VLAN your ISP gave you for the internet. Some VLANs are an exception, listed under More.'
     && more() && said('#home-router-rest') === LONG.slice(LONG.indexOf('This line')), 'home: a long router line is cut after its first instruction');
  St.renderRouterSay('set VLAN 14.', true);
  ok(said('#home-router') === 'Set VLAN 14.' && !more() && said('#home-router-rest') === '', 'home: a short one has no More');
  St.renderRouterSay('set no VLAN, the stick adds the tag.', true);
  ok(!more(), 'home: nor one sentence with a comma');
  St.renderRouterSay('it depends on the VLAN your ISP gave you for the internet. If your ISP gave you VLAN 10, set VLAN 12.', true);
  ok(said('#home-router') === 'It depends on the VLAN your ISP gave you for the internet.' && more(), 'home: it depends, and the cases under More');

  /* Alarms of the module and of the signal, in plain words. */
  const alarmed = (lines) => { St.renderStatus(raw('-18.42', '2.15') + 'RTK.0> gpon get alarm-status\n' + lines, undefined, undefined); return q('#home-alarms').hidden ? '' : said('#home-alarms'); };
  ok(alarmed('Alarm LOS, status: clear\nAlarm SF, status: clear\n  TF Alarm          : clear\n') === '', 'home: no alarm, nothing said');
  ok(/many errors/i.test(alarmed('Alarm SF, status: occur\n')), 'home: signal fail');
  ok(/more errors than it should/i.test(alarmed('  SD Alarm          : raised\n')), 'home: signal degrade');
  ok(/transmitter reports a fault/i.test(alarmed('  TF Alarm          : raised\n')), 'home: transmit fault');
  ok(/raises an alarm \(LCDA\)/.test(alarmed('  LCDA Alarm        : raised\n')), 'home: an alarm with no words of its own is still said');
  ok(alarmed('Alarm LOS, status: occur\nAlarm LOF, status: occur\n') === '' && q('#home-los').hidden === false, 'home: lost light keeps its own note, once');
  const both = alarmed('Alarm SF, status: occur\nAlarm SD, status: occur\n');
  ok(/many errors/i.test(both) && !/more errors than it should/i.test(both), 'home: signal fail covers degrade');
  ok(!INTERNAL.test(both) && !/\b(SF|SD|TF)\b/.test(both + alarmed('  TF Alarm : raised\n')), 'home: no alarm codes in the plain ones');
  alarmed('');

  const page = html.slice(html.indexOf('id="p-home"'), html.indexOf('id="p-settings"'));
  ok(!INTERNAL.test(page.replace(/<[^>]*>/g, ' ')), 'home: no internal words in the markup');
  ok(!/\b(get|send|fetch)\(/.test(read('home.js')) && !/setInterval|setTimeout/.test(read('home.js')), 'home: no request and no poll of its own');
  ok(/:root\[data-mode="simple"\] #p-status/.test(read('style.css')) && /:root\[data-mode="advanced"\] \.tabs\.simple/.test(read('style.css'))
     && /body\.pwgate #modetoggle/.test(read('style.css')), 'mode: style.css shows one mode, and no switch at the password step');
  globalThis.localStorage = keep.ls;
  if (keep.ls === undefined) delete globalThis.localStorage;
  location.hash = keep.hash;
  S.FW = keep.fw;
}

/* --- simple mode: the Settings page ---------------------------------------- */
{
  const T = await import(join(root, 'web', 'settings.js'));
  const { EDITS } = await import(join(root, 'web', 'state.js'));
  const q = (sel) => doc.querySelector(sel);
  const panes = ['#simple-note', '#se-line', '#se-vlan', '#se-stick'];
  const host = () => ({ nodeType: 1, children: panes.map(q) });
  const mark = (t) => q('#st-settings-' + t).dataset.mark;
  const keep = { fw: S.FW, values: S.VALUES, settings: S.SETTINGS, fetch: globalThis.fetch };
  const walk = (n, pred) => [...(pred(n) ? [n] : []), ...(n.children || []).flatMap((c) => walk(c, pred))];
  const barNode = () => q('#simple-bar');
  const byId = (id) => [...walk(host(), (n) => n.id === id), ...walk(barNode(), (n) => n.id === id)][0];
  const radios = () => walk(host(), (n) => n.tagName === 'input' && n.type === 'radio');
  const text = () => textOf(host()) + (barNode().hidden ? '' : textOf(barNode()));
  const type = (id, v) => { const i = byId(id); i.value = v; i.oninput(); };
  const pick = (v) => { const r = radios().find((x) => x.value === v); r.checked = true; r.onchange(); };
  const press = () => byId('simple-save').onclick();
  const button = (re) => [...walk(host(), (n) => n.tagName === 'button' && re.test(textOf(n))), ...walk(barNode(), (n) => n.tagName === 'button' && re.test(textOf(n)))][0];
  const pwType = (pw) => { type('simple-pass', pw); type('simple-pass2', pw); };

  /* A stick: what it stores, and what a save sends to it. */
  let sent = [];
  let store = {};
  /* The VLAN question of Config is asked here too: answered yes, and kept. */
  let questions = [];
  const keepConfirm = globalThis.confirm;
  globalThis.confirm = (t) => { questions.push(t); return true; };
  let passwordAnswer = { ok: true };
  globalThis.fetch = async (path, opts) => {
    const ans = (j) => ({ ok: true, status: 200, json: async () => j, text: async () => '' });
    const p = String(path).split('?')[0];
    if (opts && opts.method === 'POST') {
      const body = Object.fromEntries(new URLSearchParams(opts.body));
      sent.push([p, body]);
      if (p === '/api/config') {
        const keys = Object.keys(body).filter((k) => k !== '_confirm');
        for (const k of keys) store[k] = body[k];
        return ans({ results: keys.map((name) => ({ name, value: body[name], ok: true })), needs: keys.some((k) => !/^(LAN_|ELAN_)/.test(k)) ? ['omci'] : [], apply: 'none' });
      }
      if (p === '/api/switch') return ans({ ok: true, on: body.on === '1' });
      if (p === '/api/password') return ans(passwordAnswer);
      return ans({ ok: true, exit: 0, output: '' });
    }
    if (p === '/api/values') return ans({ ...store });
    return keep.fetch(path, opts);
  };
  const HELD = {
    GPON_SN: 'ODIA00112233', GPON_PLOAM_PASSWD: '31323334350000000000', LOID: 'user1', LOID_PASSWD: 'pw1',
    ELAN_MAC_ADDR: '001122334455', ONU_VENDOR_ID: '', GPON_ONU_MODEL: '', ONU_HW_VERSION: '', OMCI_SW_VER1: '', OMCI_SW_VER2: '',
    OMCI_VENDOR_PRODUCT_CODE: '', OMCC_VER: '160', VLAN_CFG_TYPE: '0', VLAN_MANU_MODE: '0', VLAN_MANU_TAG_VID: '110',
    VLAN_MANU_TAG_PRI: '255', VLAN_MANU_OUTER_VID: '', SVLAN_TPID_8100: '0', LAN_IP_ADDR: '192.168.1.1', LAN_SUBNET: '255.255.255.0',
  };
  const STALE = { ...HELD, VLAN_MANU_OUTER_VID: '20', SVLAN_TPID_8100: '1' };
  const MODEL = { ...HELD, ONU_VENDOR_ID: 'HWTC', GPON_ONU_MODEL: 'HG8010H', ONU_HW_VERSION: 'V5', OMCI_SW_VER1: 'A1', OMCI_SW_VER2: 'A2', OMCI_VENDOR_PRODUCT_CODE: '7' };
  const show = async (values, fw = {}) => {
    store = { ...values };
    S.VALUES = { ...values };
    S.FW = { defaultauth: false, authsaved: true, authuser: 'operator', switches: {}, ...fw };
    sent = [];
    T.resetSettings();
    T.renderSettings();
    await new Promise((r) => setTimeout(r, 0));
  };
  const configs = () => sent.filter(([p]) => p === '/api/config').map(([, b]) => { const c = { ...b }; delete c._confirm; return c; });
  const paths = () => sent.map(([p]) => p);
  let asked = 0;
  T.wireSettings({
    changePassword: async (f) => { asked++; sent.push(['/api/password', f]); return passwordAnswer.ok; },
    afterPassword: async () => {},
  });

  await show(HELD);
  const IDS = ['simple-sn', 'simple-ploam', 'simple-loid', 'simple-loidpw', 'simple-mac', 'simple-vendor', 'simple-model', 'simple-hwver', 'simple-sw1', 'simple-sw2',
    'simple-product', 'simple-ip', 'simple-mask', 'simple-user', 'simple-pass', 'simple-pass2', 'simple-cur'];
  ok(IDS.every((id) => byId(id)), 'settings: every field is on the one page: ' + IDS.filter((id) => !byId(id)));
  /* An id of this page that is also one of the page around it draws one into
     the other: #set-line is the Line block of Config. */
  const ids = walk(host(), (n) => Boolean(n.id)).map((n) => n.id);
  const page = readFileSync(join(root, 'web', 'index.html'), 'utf8');
  const taken = ids.filter((id) => page.includes(`id="${id}"`) || /^set-/.test(id));
  ok(ids.length > 15 && !taken.length && !/getElementById|\$\('#set-line'\)/.test(readFileSync(join(root, 'web', 'home.js'), 'utf8')),
     'settings: no id of Config is used again: ' + taken);
  ok(radios().map((r) => r.value).join() === 'olt,router,stick' && radios()[0].checked, 'settings: three VLAN choices, Automatic first');
  ok(byId('simple-model-block').open === false, 'settings: the old router model is closed when nothing is stored');
  ok(byId('simple-ploam').value === '' && byId('simple-loidpw').value === '' && byId('simple-sn').value === 'ODIA00112233', 'settings: stored values filled in, secrets not');
  ok(walk(barNode(), (n) => n.tagName === 'button' && /^Save/.test(textOf(n))).length === 1
     && !walk(host(), (n) => n.tagName === 'button' && /^Save/.test(textOf(n))).length, 'settings: one Save, in the save bar');
  ok(barNode().hidden === true, 'settings: no save bar while nothing is changed');
  type('simple-sn', 'ODIA99887766');
  pick('router');
  ok(barNode().hidden === false && /Changed: serial number, internet VLAN\./.test(text()), 'settings: the bar says what changed: ' + textOf(barNode()));
  button(/^Discard/).onclick();
  ok(barNode().hidden === true && byId('simple-sn').value === 'ODIA00112233' && radios()[0].checked, 'settings: Discard puts it back');

  ok(byId('simple-pwfold').tagName === 'details' && !byId('simple-pwfold').open
     && walk(byId('simple-pwfold'), (n) => n.id === 'simple-user')[0].value === 'operator', 'settings: the password is folded, with the name in use');
  ok(!walk(host(), (n) => n.type === 'checkbox').length, 'settings: no checkbox rows');
  const show_ = walk(host(), (n) => n.tagName === 'button' && textOf(n) === 'Show')[0];
  show_.onclick();
  ok(byId('simple-ploam').type === 'text' && textOf(show_) === 'Hide', 'settings: Show reveals the field it sits in');
  const pairOf = (a, b) => walk(host(), (n) => n.className === 'simple-pair').some((p) => walk(p, (x) => x.id === a).length && walk(p, (x) => x.id === b).length);
  ok([['simple-loid', 'simple-loidpw'], ['simple-ip', 'simple-mask'], ['simple-sw1', 'simple-sw2'], ['simple-vendor', 'simple-model']].every(([a, b]) => pairOf(a, b)),
     'settings: related fields share a row');
  ok(/\.simple-pair \{[^}]*grid/.test(readFileSync(join(root, 'web', 'style.css'), 'utf8')), 'settings: laid out as a grid');
  await show({ ...HELD, GPON_SN: '4F44494100112233' });
  ok(byId('simple-sn').value === 'ODIA00112233', 'settings: a serial stored as hex shows as letters');
  await press();
  ok(sent.length === 0, 'settings: and showing it so writes nothing');
  await show(HELD, { authuser: undefined });
  ok(byId('simple-user').value === '', 'settings: an unknown user name is not guessed');

  /* A save of what is shown changes nothing, whatever is stored. */
  for (const [what, values] of [['defaults', HELD], ['leftovers', STALE], ['model stored, switch off', MODEL],
    ['two VLANs', { ...HELD, VLAN_CFG_TYPE: '1', VLAN_MANU_MODE: '1', VLAN_MANU_OUTER_VID: '20' }],
    ['router tags', { ...STALE, VLAN_CFG_TYPE: '1' }], ['stick tags', { ...STALE, VLAN_CFG_TYPE: '1', VLAN_MANU_MODE: '1' }]]) {
    await show(values);
    await press();
    ok(sent.length === 0, `settings round trip, ${what}: nothing is written: ${JSON.stringify(sent)}`);
  }

  /* Only what was changed is written. */
  await show(STALE);
  type('simple-sn', 'ODIA99887766');
  ok(/drops the internet/i.test(text()), 'settings: says before the save that the internet drops');
  await press();
  ok(configs().length === 1 && JSON.stringify(configs()[0]) === '{"GPON_SN":"ODIA99887766"}', 'settings: a new serial writes the serial alone: ' + JSON.stringify(sent));
  ok(/Saved\./.test(text()) && !/GPON_SN/.test(text()), 'settings: the result of the save, without key names');
  ok(!paths().includes('/api/switch') && paths().includes('/api/apply'), 'settings: no identity switch, and it is applied ' + paths());
  await show(HELD);
  type('simple-ploam', '0123456789');
  type('simple-mac', '00AABBCCDDEE');
  await press();
  ok(JSON.stringify(configs()) === '[{"ELAN_MAC_ADDR":"00AABBCCDDEE"}]', 'settings steps: the rest first: ' + JSON.stringify(sent));
  ok(barNode().hidden === false && /One more step: now the new ISP login/.test(text()) && textOf(byId('simple-save')) === 'Save the ISP login', 'settings steps: and it says the save is not over: ' + textOf(barNode()));
  sent = [];
  await press();
  ok(JSON.stringify(configs()) === '[{"GPON_PLOAM_PASSWD":"30313233343536373839"}]', 'settings steps: then the login, in the stored form: ' + JSON.stringify(sent));
  ok(!/One more step/.test(text()), 'settings steps: and it is over');

  /* The VLAN. */
  await show(HELD);
  pick('router');
  await press();
  ok(JSON.stringify(configs()[0]) === '{"VLAN_CFG_TYPE":"1"}', 'settings VLAN: the router adds it: ' + JSON.stringify(sent));
  await show(HELD);
  pick('stick');
  type('simple-vid', '35');
  await press();
  ok(configs()[0].VLAN_CFG_TYPE === '1' && configs()[0].VLAN_MANU_MODE === '1' && configs()[0].VLAN_MANU_TAG_VID === '35'
     && !('VLAN_MANU_TAG_PRI' in configs()[0]), 'settings VLAN: the stick adds it: ' + JSON.stringify(sent));
  await show({ ...HELD, VLAN_CFG_TYPE: '1', VLAN_MANU_MODE: '1', VLAN_MANU_OUTER_VID: '20' });
  ok(!radios().length && /Set in Advanced/.test(text()) && walk(host(), (n) => n.tagName === 'a' && n.href === '#config/vlan').length === 1,
     'settings VLAN: another set-up reads Set in Advanced, with a link');
  type('simple-sn', 'ODIA99887766');
  await press();
  ok(JSON.stringify(configs()[0]) === '{"GPON_SN":"ODIA99887766"}', 'settings VLAN: and a save leaves it alone');

  await show(STALE);
  pick('router');
  await press();
  ok(configs()[0] && configs()[0].VLAN_CFG_TYPE === '1' && configs()[0].VLAN_MANU_OUTER_VID === '' && configs()[0].SVLAN_TPID_8100 === '0',
     'settings VLAN: what an old set-up left behind goes with the choice: ' + JSON.stringify(sent));

  /* Three subtabs, one bar. */
  const markup = readFileSync(join(root, 'web', 'index.html'), 'utf8');
  ok([...markup.matchAll(/<button role="tab" id="st-settings-(\w+)" aria-controls="se-\1" data-sub="\1">/g)].map((m) => m[1]).join() === 'line,vlan,stick',
     'settings tabs: Line, VLAN and This stick, each with its address, by the subtab component');
  const within = (pane, id) => walk(q(pane), (n) => n.id === id).length === 1;
  ok(within('#se-line', 'simple-sn') && within('#se-line', 'simple-model-block') && within('#se-stick', 'simple-ip')
     && within('#se-stick', 'simple-pwfold') && walk(q('#se-vlan'), (n) => n.type === 'radio').length === 3, 'settings tabs: each field on its subtab');
  await show(HELD);
  ok(!mark('line') && !mark('vlan') && !mark('stick'), 'settings tabs: nothing marked at first');
  type('simple-sn', 'ODIA99887766');
  pick('router');
  ok(mark('line') === 'dirty' && mark('vlan') === 'dirty' && !mark('stick'), 'settings tabs: an unsaved change is marked on its subtab');
  location.hash = 'settings/vlan';
  T.renderSettings();
  ok(byId('simple-sn').value === 'ODIA99887766' && /Changed: serial number, internet VLAN\./.test(text()), 'settings tabs: an edit is kept on another subtab, and the bar names all');
  ok(/#simple-tabs \[data-mark="bad"\]::after/.test(readFileSync(join(root, 'web', 'style.css'), 'utf8')), 'settings tabs: the mark is drawn');
  await show(HELD);
  location.hash = 'settings';
  pwType('abc');
  await press();
  ok(mark('stick') === 'bad' && location.hash.replace('#', '') === 'settings/stick' && sent.length === 0, 'settings tabs: a failed check opens the subtab it is on: ' + location.hash);

  /* Problems: nothing is written. */
  await show(HELD);
  type('simple-sn', 'nonsense');
  pick('stick');
  type('simple-vid', '5000');
  type('simple-pass', 'abcdef');
  type('simple-pass2', 'abcdeg');
  await press();
  ok(sent.length === 0 && /Nothing was saved/.test(text()), 'settings: one bad field and nothing is written');
  ok(textOf(byId('simple-sn-msg')) !== '' && textOf(byId('simple-vid-msg')) !== '' && textOf(byId('simple-pass2-msg')) !== '', 'settings: each bad field says why');

  /* The identity switch. */
  await show(MODEL);
  ok(byId('simple-model-block').open === true && /NOT being sent/.test(text()), 'settings model: stored and not sent is said plainly');
  await show(MODEL, { switches: { 'omci-identity.on': true } });
  ok(!/NOT being sent/.test(text()), 'settings model: no warning while they are sent');
  await show(HELD);
  ok(!/NOT being sent/.test(text()), 'settings model: nor with nothing stored');
  S.SETTINGS = keep.settings && Object.keys(keep.settings).length ? keep.settings
    : { GPON_ONU_MODEL: { name: 'GPON_ONU_MODEL', action: 'omci', apply: 'internet', reader: 'omcid /etc/config/omci-identity.on' } };
  await show(HELD);
  type('simple-model', 'HG8010H');
  ok(/turns on/i.test(text()), 'settings model: says that saving turns the switch on');
  await press();
  ok(paths().indexOf('/api/switch') >= 0 && paths().indexOf('/api/switch') < paths().indexOf('/api/config')
     && sent.find(([p]) => p === '/api/switch')[1].on === '1', 'settings model: the switch goes on before the write: ' + paths());
  {
    await show(MODEL);
    const keepC = globalThis.confirm;
    const said = [];
    globalThis.confirm = (t) => { said.push(t); return false; };
    await button(/Send them/).onclick();
    ok(said.length === 1 && paths().length === 0 && /internet drops/.test(said[0]) && /saved earlier and not applied/.test(said[0])
       && /VLAN change waits/.test(said[0]) && Object.entries(S.VALUES).some(([k, v]) => k === 'GPON_ONU_MODEL' && v && said[0].includes(v)),
       'settings model: Send them asks first and names what else is applied: ' + said[0]);
    globalThis.confirm = keepC;
  }
  await show(MODEL);
  await button(/Send them/).onclick();
  ok(paths().join().startsWith('/api/switch') && !paths().includes('/api/config'), 'settings model: Send them turns the switch on and writes no key');
  S.SETTINGS = keep.settings;

  /* The address is tried on its own. */
  await show(HELD);
  type('simple-ip', '192.168.5.1');
  type('simple-loid', 'user2');
  await press();
  ok(configs().length === 1 && !('LAN_IP_ADDR' in configs()[0]) && /One more step: now the new address/.test(text())
     && textOf(byId('simple-save')) === 'Change the address', 'settings address: the rest is saved first: ' + JSON.stringify(sent));
  ok(byId('simple-ip').value === '192.168.5.1', 'settings address: and the new one stays in the field');
  sent = [];
  await press();
  ok(JSON.stringify(configs()[0]) === '{"LAN_IP_ADDR":"192.168.5.1"}', 'settings address: the next Save changes it: ' + JSON.stringify(sent));

  /* The password, through the one credential write. */
  await show(HELD);
  asked = 0;
  type('simple-pass', 'newpass1');
  type('simple-pass2', 'newpass1');
  type('simple-cur', 'old');
  type('simple-sn', 'ODIA99887766');
  await press();
  ok(asked === 1 && paths()[0] === '/api/password' && sent[0][1].pass === 'newpass1' && sent[0][1].current === 'old' && configs().length === 1,
     'settings password: changed first, then the rest: ' + paths());
  ok(byId('simple-pass').value === '', 'settings password: and the fields are cleared');
  await show(HELD);
  passwordAnswer = { ok: false };
  type('simple-pass', 'newpass1');
  type('simple-pass2', 'newpass1');
  type('simple-sn', 'ODIA99887766');
  await press();
  ok(configs().length === 0, 'settings password: refused, and nothing else is written');
  passwordAnswer = { ok: true };

  /* Without a password of its own the values are withheld: no form. */
  await show({ ...HELD, GPON_SN: '', LOID: '' }, { defaultauth: true, authsaved: false });
  ok(!byId('simple-sn') && barNode().hidden === true && q('#simple-tabs').hidden === true && walk(host(), (n) => n.tagName === 'a' && n.href === '#system/access').length === 1,
     'settings: no form under the default login, so a withheld value is never written back');

  /* What waits in Advanced is said here, and its Save never lies over this one. */
  await show(HELD);
  EDITS.set('LOID', 'other');
  doc.dispatchEvent(new Event('edits-changed'));
  ok(q('#simple-pending').hidden === false, 'settings: a change waiting in Advanced is said');
  EDITS.delete('LOID');
  doc.dispatchEvent(new Event('edits-changed'));
  ok(q('#simple-pending').hidden === true, 'settings: and not once it is gone');
  const css = readFileSync(join(root, 'web', 'style.css'), 'utf8');
  ok(/:root\[data-mode="simple"\] #savebar-in \{ display: none; \}/.test(css), 'settings: the Save of Config never lies over the one of Settings');

  /* Leaving the page asks while something is typed. */
  await show(HELD);
  ok(T.settingsPending() === false, 'settings: nothing pending at first');
  type('simple-sn', 'ODIA99887766');
  ok(T.settingsPending() === true, 'settings: a typed value is pending');
  ok(/settingsPending\(\)/.test(readFileSync(join(root, 'web', 'app.js'), 'utf8')), 'settings: closing the tab asks');

  /* Values read again are shown. */
  await show(HELD);
  S.VALUES = { ...HELD, GPON_SN: 'ODIA55555555' };
  doc.dispatchEvent(new Event('values-read'));
  ok(byId('simple-sn').value === 'ODIA55555555', 'settings: values read again are shown');

  /* A changed user name alone is a change, and needs a new password. */
  await show(HELD);
  type('simple-user', 'someone');
  ok(barNode().hidden === false && /Changed: password\./.test(text()), 'settings password: a new user name alone is a change: ' + textOf(barNode()));
  await press();
  ok(sent.length === 0 && textOf(byId('simple-pass2-msg')) !== '', 'settings password: and asks for the new password');

  /* A save that is not made keeps what was typed. */
  await show(HELD);
  pick('stick');
  type('simple-vid', '35');
  globalThis.confirm = () => false;
  await press();
  globalThis.confirm = (t) => { questions.push(t); return true; };
  ok(configs().length === 0 && byId('simple-vid').value === '35', 'settings VLAN: a cancelled save keeps the VLAN ID: ' + byId('simple-vid').value);

  /* The button of the next step names what the next Save writes. */
  await show(HELD);
  type('simple-loid', 'user2');
  type('simple-mac', '00AABBCCDDEE');
  await press();
  ok(textOf(byId('simple-save')) === 'Save the ISP login', 'settings steps: the next step is named');
  type('simple-mac', '00AABBCCDD11');
  ok(textOf(byId('simple-save')) === 'Save' && !/One more step/.test(text()), 'settings steps: not while another change comes first: ' + textOf(barNode()));

  /* The switch goes back off where no detail of the old router was written. */
  const fetched = globalThis.fetch;
  globalThis.fetch = async (path, opts) => {
    if (String(path) === '/api/config' && opts && opts.method === 'POST') {
      sent.push(['/api/config', Object.fromEntries(new URLSearchParams(opts.body))]);
      return { ok: true, status: 200, json: async () => ({ results: [{ name: 'GPON_ONU_MODEL', ok: false, error: 'no' }], needs: [] }), text: async () => '' };
    }
    return fetched(path, opts);
  };
  S.SETTINGS = Object.keys(keep.settings).length ? keep.settings
    : { GPON_ONU_MODEL: { name: 'GPON_ONU_MODEL', action: 'omci', apply: 'internet', reader: 'omcid /etc/config/omci-identity.on' } };
  await show(HELD);
  type('simple-model', 'HG8010H');
  await press();
  ok(sent.filter(([p]) => p === '/api/switch').map(([, b]) => b.on).join() === '1,0', 'settings model: a refused write turns the switch back off: ' + paths());
  globalThis.fetch = fetched;
  S.SETTINGS = keep.settings;

  /* A safe-mode boot after a password was saved. */
  await show(HELD, { defaultauth: true, authsaved: true });
  ok(/after (a|the) restart/i.test(text()) && !/Set a password/.test(text()), 'settings: on a safe-mode boot, after the restart: ' + text());

  /* A request of a button that fails is said. */
  await show(MODEL);
  const answering = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error('no answer'); };
  await button(/Send them/).onclick();
  globalThis.fetch = answering;
  ok(/no answer/.test(text()), 'settings model: a failed Send them is said: ' + textOf(barNode()));

  ok(!/Config\b/.test(textOf({ nodeType: 1, children: [], _text: readFileSync(join(root, 'web', 'wizard.js'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').match(/'[^'\n]*'/g).join(' ') })),
     'settings: the wizard no longer sends people to Config');
  const src = readFileSync(join(root, 'web', 'settings.js'), 'utf8');
  ok(!/\/api\/config/.test(src) && !/'VLAN_CFG_TYPE'|'VLAN_MANU_MODE'/.test(src), 'settings: no write and no VLAN rule of its own');

  globalThis.fetch = keep.fetch;
  globalThis.confirm = keepConfirm;
  S.FW = keep.fw; S.VALUES = keep.values; S.SETTINGS = keep.settings;
}

/* --- simple mode: the System page --------------------------------------- */
{
  const Sy = await import(join(root, 'web', 'system.js'));
  const fwm = await import(join(root, 'web', 'firmware.js'));
  const { buildTar, crc32 } = await import(join(root, 'web', 'slotfile.js'));
  const { renderTrial } = await import(join(root, 'web', 'firmware.js'));
  const q = (id) => doc.querySelector(id);
  const realFetch = globalThis.fetch;
  const realConfirm = globalThis.confirm;
  const realFW = S.FW;
  let fw;
  let sent = [];
  let asked = [];
  let answer = true;
  let wrote = null;
  const kern = { odi: 'Linux Kernel Image 6.18', stock: 'Linux Kernel Image' };
  const firmware = (booted, committed, otherKind) => ({
    running: 'v1.2.3', defaultauth: false, env: { sw_active: booted, sw_commit: committed, sw_tryactive: '2' },
    slots: { [booted]: { kernel: kern.odi }, [booted === '0' ? '1' : '0']: otherKind ? { kernel: kern[otherKind] } : {} },
  });
  globalThis.fetch = async (path, opts = {}) => {
    if (opts.method === 'POST') sent.push(String(opts.body));
    const body = opts.method === 'POST' ? { ok: true } : fw;
    /* What the other place holds once it is written. */
    if (wrote && String(opts.body).startsWith('action=write')) fw = wrote;
    return { ok: true, status: 200, json: async () => structuredClone(body), text: async () => JSON.stringify(body) };
  };
  globalThis.confirm = (text) => { asked.push(text); return answer; };
  /* An earlier block can leave a write being followed. */
  const { followDeps } = await import(join(root, 'web', 'firmware.js'));
  followDeps.busy = false;
  const show = async (f) => { fw = f; S.FW = structuredClone(f); sent = []; asked = []; Sy.resetSystem(); await Sy.renderSystem(); };
  const seen = () => ['#sys-trial', '#sys-install', '#sys-noinstall', '#sys-writing'].filter((id) => !q(id).hidden).join();

  const markup = readFileSync(join(root, 'web', 'index.html'), 'utf8');
  const page = markup.slice(markup.indexOf('<section id="p-maintenance"'), markup.indexOf('<section id="p-status"'));
  const words = page.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ');
  const PLAIN = /\b(partition|slot|U-Boot|sw_\w+|OMCI|ONU|MIB|GEM|reboot)\b/i;
  ok(['Firmware', 'Restart', 'Get help'].every((h) => page.includes('<h2>' + h + '</h2>')) && page.includes('id="sys-backup"'), 'system: the sections');
  ok(['firmware', 'backup', 'help'].every((n) => page.includes('data-sub="' + n + '"') && page.includes('id="st-maintenance-' + n + '"')), 'system: three subtabs');
  const subOf = (id) => page.slice(page.lastIndexOf('<div class="sub"', page.indexOf(id)), page.indexOf(id)).match(/id="(sy-\w+)"/)?.[1];
  ok(['id="sys-version"', 'id="sys-install"', 'id="sys-keep"', 'id="sys-restart"'].every((id) => subOf(id) === 'sy-firmware')
     && subOf('id="sys-backup"') === 'sy-backup' && ['id="sys-diag"', 'id="sys-docs"', 'id="sys-report"', 'href="#system/firmware">Advanced'].every((id) => subOf(id) === 'sy-help'),
     'system: each thing on its subtab');
  ok(!/Reset settings|sys-reset/.test(page), 'system: simple mode offers no reset');
  ok(!PLAIN.test(words), 'system: no technical words: ' + (PLAIN.exec(words) || [''])[0]);
  const reset = markup.slice(markup.indexOf('<h2>Reset the service config</h2>'), markup.indexOf('id="reset-go"')).replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ');
  ok(/Kept:/.test(reset) && /Lost:/.test(reset) && /not a factory reset/.test(reset), 'system: the reset of Advanced says what is kept and lost');
  ok(/#sys-trial:not\(\[hidden\]\)\)\s*#trialbanner\s*\{\s*display: none/.test(readFileSync(join(root, 'web', 'style.css'), 'utf8')),
     'system: Keep is offered once on a trial');

  await show(firmware('0', '0', 'odi'));
  ok(q('#sys-version').textContent === 'v1.2.3' && seen() === '#sys-install', 'system: a version can be installed: ' + seen());
  await show(firmware('0', '0', 'stock'));
  ok(seen() === '#sys-install', 'system: a version can be installed over the original firmware: ' + seen());
  await show(firmware('0', '0', ''));
  ok(seen() === '#sys-install', 'system: and over what cannot be told: ' + seen());
  const noRun = firmware('0', '0', 'odi');
  delete noRun.env.sw_active;
  ok(Sy.installState(noRun) === 'unsure', 'system: not where the running place is unknown');
  await show(firmware('1', '0', 'stock'));
  ok(seen() === '#sys-trial' && Sy.installState(fw) === 'trial', 'system: on a trial, keep or go back and no install: ' + seen());
  q('#sys-keep').onclick = null;
  Sy.wireSystem();

  await q('#sys-keep').onclick();
  ok(/^Keep this version\?/.test(asked[0] || '') || /Commit/.test(asked[0] || ''), 'system: Keep asks');
  sent = []; asked = []; answer = false;
  await q('#sys-back').onclick();
  await q('#sys-restart').onclick();
  ok(sent.length === 0 && asked.length === 2 && /on trial is not kept/.test(asked[1]) && !PLAIN.test(asked.join(' ')), 'system: nothing restarts without a yes');

  /* What a restart brings up is said: the original firmware, or a trial. */
  await show(firmware('1', '0', 'stock'));
  answer = false;
  await q('#sys-back').onclick();
  await q('#sys-restart').onclick();
  ok(asked.length === 2 && asked.every((t) => /original firmware/.test(t)), 'system: going back to the original firmware is said: ' + asked[1]);
  const armed = firmware('0', '0', 'stock');
  armed.env.sw_tryactive = '1';
  await show(armed);
  await q('#sys-restart').onclick();
  ok(/trial of the original firmware is waiting/.test(asked[0]), 'system: a waiting trial is said: ' + asked[0]);
  answer = true;

  await show(firmware('0', '0', 'odi'));
  ok(Sy.installing() === false && /installing\(\)/.test(readFileSync(join(root, 'web', 'app.js'), 'utf8')), 'system: closing the tab asks during an install');

  /* Install: one question, then upload, write, try and restart, in that order. */
  answer = true;
  let uploads = 0;
  class Xhr {
    constructor() { this.upload = {}; }
    open() {}
    send() { uploads++; this.status = 200; this.responseText = '{"ok":true,"bytes":10,"sha256":"ab"}'; this.onload(); }
  }
  const realXhr = globalThis.XMLHttpRequest;
  globalThis.XMLHttpRequest = Xhr;
  /* A release file, whose kernel names itself. */
  const image = (name) => {
    const data = new Uint8Array(100).fill(7);
    const k = new Uint8Array(64 + data.length);
    const v = new DataView(k.buffer);
    v.setUint32(0, 0x27051956);
    v.setUint32(12, data.length);
    v.setUint32(24, crc32(data));
    k[28] = 5;
    k[29] = 5;
    for (let i = 0; i < name.length; i++) k[32 + i] = name.charCodeAt(i);
    k.set(data, 64);
    v.setUint32(4, crc32(k.subarray(0, 64)));
    return buildTar(['fwu.sh', 'md5.txt', 'uImage', 'rootfs'].map((n) => ({ name: n, data: n === 'uImage' ? k : new Uint8Array(10) })));
  };
  const pick = (bytes) => {
    const blob = new Blob([bytes]);
    q('#sys-file').files = [{ name: 'new.tar', size: blob.size, slice: (x, y) => blob.slice(x, y), arrayBuffer: () => blob.arrayBuffer() }];
  };
  const press = async () => { uploads = 0; await q('#sys-install-go').onclick(); await new Promise((r) => setTimeout(r, 20)); };

  await show(firmware('0', '0', 'odi'));
  q('#sys-file').files = [];
  await press();
  ok(asked.length === 0 && uploads === 0 && /Pick the file/.test(textOf(q('#sys-out'))), 'install: a file is needed');
  pick(image(kern.stock));
  await press();
  ok(asked.length === 0 && uploads === 0 && sent.length === 0 && /not an odi-oss version/.test(textOf(q('#sys-out'))),
     'install: a file that is not odi-oss is refused before anything is sent: ' + textOf(q('#sys-out')));
  pick(image(kern.odi));
  answer = false;
  await press();
  ok(asked.length === 1 && uploads === 0 && sent.length === 0, 'install: asked before the upload, and Cancel sends nothing');
  ok(/^Install this firmware\?/.test(asked[0]) && /two partitions/.test(asked[0]) && /not running/.test(asked[0])
     && /now holds: odi-oss \(kernel 6\.18\)\. It will be replaced/.test(asked[0]) && /settings are not touched/.test(asked[0])
     && /goes back to this one by itself/.test(asked[0]) && /Keep this version/.test(asked[0]) && /Are you sure you want to proceed\?$/.test(asked[0])
     && !/original firmware from here/.test(asked[0]), 'install: what the question says: ' + asked[0]);
  await show(firmware('0', '0', 'stock'));
  await press();
  ok(/now holds: the original firmware \(OEM\)/.test(asked[0]) && /not be able to go back to the original firmware from here/.test(asked[0]),
     'install: over the original firmware it says what is lost: ' + asked[0]);
  await show(firmware('0', '0', ''));
  await press();
  ok(/now holds: unknown/.test(asked[0]) && /may be the original firmware/.test(asked[0]), 'install: unknown is said: ' + asked[0]);

  answer = true;
  await show(firmware('0', '0', 'stock'));
  wrote = firmware('0', '0', 'odi');
  await press();
  ok(uploads === 1 && /^action=write&partition=1&sha256=ab$/.test(sent[0] || '') && sent[1] === 'action=try&partition=1' && sent[2] === 'action=reboot&partition=',
     'install: upload, write, try and restart: ' + uploads + ' ' + sent.join(' '));
  wrote = null;

  /* The file that was read and accepted is the one sent, whatever the picker
     holds by the time the question is answered. */
  const plainConfirm = globalThis.confirm;
  let during = () => {};
  globalThis.confirm = (text) => { const yes = plainConfirm(text); during(); return yes; };
  const xhrSend = Xhr.prototype.send;
  let bodies = [];
  Xhr.prototype.send = function send(body) { bodies.push(body); xhrSend.call(this); };
  followDeps.busy = false;
  await show(firmware('0', '0', 'odi'));
  pick(image(kern.odi));
  const accepted = q('#sys-file').files[0];
  during = () => pick(image(kern.stock));
  wrote = firmware('0', '0', 'odi');
  await press();
  ok(bodies.length === 1 && bodies[0] === accepted, 'install: the file that was checked is the one sent');
  wrote = null;
  for (const [what, change] of [['emptied', () => { q('#sys-file').files = []; }]]) {
    followDeps.busy = false;
    await show(firmware('0', '0', 'odi'));
    pick(image(kern.odi));
    during = change;
    wrote = firmware('0', '0', 'odi');
    await Promise.race([press(), new Promise((r) => setTimeout(r, 200))]);
    ok(!q('#sys-install-go').disabled && sent.length === 3, `install: a picker ${what} during the question changes nothing: ` + sent.join(' '));
    wrote = null;
  }

  /* What the question named is what gets replaced: another tab can write there
     while it is open, or while the file travels. */
  followDeps.busy = false;
  await show(firmware('0', '0', 'odi'));
  pick(image(kern.odi));
  during = () => { fw = firmware('0', '0', 'stock'); };
  await press();
  ok(sent.length === 0 && /nothing was written/.test(textOf(q('#sys-out'))),
     'install: the other place changed during the question, so nothing is written: ' + sent.join(' '));

  /* Advanced, the same. */
  followDeps.busy = false;
  const was = { ...firmware('0', '0', 'odi'), exe: '/bin/confd' };
  fw = was;
  sent = [];
  during = () => { fw = firmware('0', '0', 'stock'); };
  await fwm.writeImage('1', was);
  await new Promise((r) => setTimeout(r, 20));
  ok(sent.length === 0 && /nothing was written/.test(textOf(q('#fwout'))),
     'write: the partition changed during the question, so nothing is written: ' + sent.join(' '));
  globalThis.confirm = plainConfirm;
  Xhr.prototype.send = xhrSend;

  /* The guard after the write stays. */
  followDeps.busy = false;
  await show(firmware('0', '0', 'odi'));
  wrote = firmware('0', '0', 'stock');
  await press();
  ok(sent.length === 1 && /^action=write&/.test(sent[0]) && /not started/.test(textOf(q('#sys-out'))),
     'install: what does not read back as odi-oss is not started: ' + sent.join(' '));
  wrote = null;
  globalThis.XMLHttpRequest = realXhr;

  /* The dialog itself: Cancel holds the focus, the button names what it does,
     and a copy can be saved first. Advanced asks the same. */
  const dlg = q('#ask-dialog');
  let focused = '';
  dlg.showModal = () => {};
  q('#ask-cancel').focus = () => { focused = 'cancel'; };
  q('#ask-ok').focus = () => { focused = 'ok'; };
  const find = (n, pred) => (pred(n) ? n : (n.children || []).reduce((a, c) => a || find(c, pred), null));
  const copyBtn = () => find(q('#ask-body'), (n) => n.tagName === 'button' && /Download a copy first/.test(textOf(n)));
  const ADV = { exe: '/bin/confd', slot_restore: true };
  for (const [held, label, copy] of [['stock', 'Replace the original firmware', true], ['odi', 'Install', false], ['', 'Install', true]]) {
    focused = '';
    const p = fwm.writeImage('1', { ...ADV, ...firmware('0', '0', held) });
    await new Promise((r) => setTimeout(r, 0));
    ok(/Install this firmware\?/.test(textOf(q('#ask-head'))) && /now holds:/.test(textOf(q('#ask-body'))), 'dialog: Advanced asks the same question');
    ok(focused === 'cancel' && q('#ask-ok').textContent === label, 'dialog: ' + (held || 'unknown') + ': Cancel focused, button ' + q('#ask-ok').textContent);
    ok(!!copyBtn() === copy, 'dialog: ' + (held || 'unknown') + ': the copy is offered: ' + !!copyBtn());
    if (held === 'stock') {
      const got = [];
      const keepF = globalThis.fetch;
      globalThis.fetch = async (path) => { got.push(path); return { ok: false, status: 403, text: async () => 'refused here' }; };
      await copyBtn().onclick();
      globalThis.fetch = keepF;
      ok(got[0] === '/api/flash-backup' && /refused here/.test(textOf(q('#ask-body'))) && q('#ask-ok').disabled === false,
         'dialog: the copy is the whole flash download, and a refusal is shown: ' + got.join());
    }
    q('#ask-cancel').onclick();
    await p;
  }
  delete dlg.showModal;

  document.documentElement.dataset.mode = 'simple';
  S.FW = { ...firmware('0', '0', 'odi'), fallback: { sw_commit: '1' } };
  renderTrial();
  ok(q('#trialbanner').hidden === false && !PLAIN.test(q('#trial-what').textContent), 'system: the spare copy in plain words: ' + q('#trial-what').textContent);
  document.documentElement.dataset.mode = 'advanced';

  /* A write that another view already follows: this page still learns its end. */
  {
    const keepGet = followDeps.get;
    let end;
    followDeps.get = () => new Promise((r) => { end = r; });
    const first = fwm.followWrite('1');
    await show({ ...firmware('0', '0', 'odi'), write: { state: 'running', slot: '1', log: '' } });
    ok(q('#sys-writing').hidden === false, 'system: a write that runs is said');
    fw = firmware('0', '0', 'odi');
    end({ write: { state: 'ok', slot: '1', rc: '0', log: '' } });
    await first;
    await new Promise((r) => setTimeout(r, 20));
    ok(q('#sys-writing').hidden === true && seen() === '#sys-install', 'system: and no longer once it ended: ' + seen());
    followDeps.get = keepGet;
  }

  ok(!/[Pp]rovider/.test(['delivery.js', 'lanes.js', 'linkcheck.js', 'services.js', 'tools.js', 'index.html']
    .map((f) => readFileSync(join(root, 'web', f), 'utf8').replace(/\/\*[\s\S]*?\*\/|<!--[\s\S]*?-->/g, '').replace(/guide\('providers'\)/g, '')).join('')),
    'words: ISP everywhere');

  /* The trial banner above every page, in the words of the mode. */
  document.documentElement.dataset.mode = 'simple';
  S.FW = firmware('1', '0', 'odi');
  renderTrial();
  ok(q('#trial-commit').textContent === 'Keep this version' && !PLAIN.test(q('#trial-what').textContent), 'system: the banner is plain in simple mode');
  document.documentElement.dataset.mode = 'advanced';
  renderTrial();
  ok(q('#trial-commit').textContent === 'Commit to this image' && /partition 1/.test(q('#trial-what').textContent), 'system: and says partitions in Advanced');

  /* One backup and one restore, moved to the page that is up. */
  Sy.placeBackup(true);
  ok(q('#backup-pair').parentNode === q('#sys-backup'), 'system: the backup blocks are on the page');
  Sy.placeBackup(false);
  ok(q('#backup-pair').parentNode === q('#backup-home'), 'system: and back in Advanced');
  ok((markup.match(/id="backup-go"/g) || []).length === 1 && (markup.match(/id="restore-file"/g) || []).length === 1, 'system: there is no second copy of them');

  globalThis.fetch = realFetch;
  globalThis.confirm = realConfirm;
  S.FW = realFW;
}


{
  /* app.js started again, each time with another first read. */
  const keep = { fetch: globalThis.fetch, hash: location.hash, fw: S.FW };
  /* Earlier checks leave a reboot pending, which stops the poll. */
  const rebooting = S.REBOOTING;
  S.REBOOTING = false;
  const loadFails = [];
  doc.addEventListener('odi-loadfail', () => loadFails.push(1));
  const start = async (tag, hash, over) => {
    card.hidden = false;
    under.inert = true;
    loadFails.length = 0;
    location.hash = hash;
    globalThis.fetch = (path, ...rest) => over(String(path)) || keep.fetch(path, ...rest);
    await import(join(root, 'web', 'app.js') + '?' + tag);
    await new Promise((r) => setTimeout(r, 50));
  };
  /* A status read that never answers: only what else is ready can take the card down. */
  const silent = (path) => (path === '/api/status' ? new Promise(() => {}) : null);
  const refused = async () => { throw new Error('no answer'); };
  const errBox = doc.querySelector('#err');
  await start('wait', '', silent);
  ok(card.hidden === false && under.inert === true && !loadFails.length, 'loading: stays while the first status is awaited');
  await start('homewait', '#home', silent);
  ok(card.hidden === false && under.inert === true, 'loading: Home waits for the first status too');
  doc.querySelector('#home-head').textContent = '';
  await start('home', '#home', () => null);
  ok(card.hidden === true && under.inert === false && doc.querySelector('#home-head').textContent !== '',
     'loading: gone once Home has its answer: ' + doc.querySelector('#home-head').textContent);
  await start('settings', '#settings/line', silent);
  ok(card.hidden === true, 'loading: Settings goes without waiting for the status');
  await start('system', '#maintenance/backup', silent);
  ok(card.hidden === true, 'loading: and so does System');
  await start('view', '#config/vlan', silent);
  ok(card.hidden === true, 'loading: another view goes without waiting for the status');
  await start('gate', '', (path) => (path === '/api/init'
    ? Promise.resolve({ ok: true, status: 200, json: async () => ({ values: VALUES, firmware: { defaultauth: true } }) })
    : silent(path)));
  ok(card.hidden === true, 'loading: nor does the password step');
  S.FW = keep.fw;
  const clearBox = () => { errBox.textContent = ''; errBox.hidden = true; };
  clearBox();
  /* The status is asked again by itself, so a first one that fails is not the
     page failing: right after a restart it did, and the next one answered. */
  let statusReads = 0;
  await start('nostatus', '', (path) => (path === '/api/status' && !statusReads++ ? refused() : null));
  ok(card.hidden === false && !loadFails.length && errBox.hidden,
     'loading: a first status that fails is not said as a failed load, nor in a red box: ' + loadFails.length);
  await (await import(join(root, 'web', 'app.js') + '?nostatus')).refresh();
  ok(card.hidden === true && !loadFails.length, 'loading: and the next one takes the card down');
  /* A start request answered 401: the page is on its way to the sign-in page. */
  const signedOut = globalThis.location.href;
  delete globalThis.fetch.watched;
  await start('signedout', '', (path) => (path === '/api/static'
    ? Promise.resolve({ ok: false, status: 401, url: '/api/static', json: async () => ({}) }) : null));
  ok(/^\/login/.test(location.href) && !loadFails.length,
     'loading: on the way to the sign-in page no failed load is said: ' + location.href + ' ' + loadFails.length);
  location.href = signedOut;
  clearBox();
  await start('nostatic', '', (path) => (path === '/api/static' ? refused() : null));
  ok(card.hidden === false && loadFails.length > 0 && errBox.hidden,
     'loading: a failed first read keeps the card, status or not, with no red box');
  await start('nostaticview', '#config/vlan', (path) => (path === '/api/static' ? refused() : null));
  ok(card.hidden === false, 'loading: and on another view too');
  /* A start that breaks part way through. */
  const find = doc.querySelector;
  delete card.dataset.app;
  doc.querySelector = (sel) => {
    if (sel === '#setup-open' && card.dataset.app) throw new Error('broken');
    return find(sel);
  };
  await start('broken', '', () => null);
  doc.querySelector = find;
  ok(card.hidden === false && loadFails.length > 0, 'loading: a start that does not finish is said on the card');
  ok(card.dataset.app === '1', 'loading: app.js marks that it has started');
  globalThis.fetch = keep.fetch; location.hash = keep.hash; S.FW = keep.fw; S.REBOOTING = rebooting;
}

/* --- the joined app.js of the release assets ------------------------------ */
/* Last: it starts a second app on the same stub page. scripts/bundle-test.py,
   which make check runs, joins the modules and names the file here. */
if (process.argv[2]) {
  const keep = globalThis.fetch;
  const asked = [];
  globalThis.fetch = (path, ...rest) => { asked.push(String(path)); return keep(path, ...rest); };
  await import(join(process.cwd(), process.argv[2]));
  await new Promise((r) => setTimeout(r, 50));
  globalThis.fetch = keep;
  ok(asked.includes('/api/init') && asked.includes('/api/status'), 'bundle: the joined file starts and reads the status');
}

console.log(failed ? `\n${failed} failed` : '\nweb modules ok');
process.exit(failed ? 1 : 0);
