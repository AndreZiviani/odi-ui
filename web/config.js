/*
 * The Config rows: one per key, rendered from the schema.
 *
 * Adding a key to the device adds a row here with no code change -- the schema
 * is data, and meta.tsv is what turns a name into a labelled, explained,
 * range-checked control. GROUPS below only decides which subtab a key lands
 * on; a key it does not name still appears, under the subtab its schema
 * section maps to, or under Other.
 */

import { joined, phrase, textNode, trText, message, setText, setAttr, bound } from './i18n.js';
import { $, el, get, createHelpToggle } from './dom.js';
import {
  S, EDITS, VLAN_SET, provenance, applyOf, dependsUnmet, gatesOthers, dropIgnoredEdits, decodeMask,
  CLASS_LABEL, CLASS_MEANS, costBadge, imageAware, settingOf, identitySwitchOn, reportedNow, twoTags, vlanPicked, outerKnown,
} from './state.js';
import { hexAscii, snFromHex, snToHex, validateInput, valueProblem, serverWarning, mgmtVlanWarning, mgmtVlanSuspended } from './validate.js';
import { renderFixedMeEditor } from './expert.js';
import { renderRoutesEditor } from './lanroutes.js';
import { renderDelivery, hasCard, filterVidsOnce, forgetFilterVids } from './delivery.js';
import { setTitle } from './status.js';

/*
 * The subtabs, grouped by what someone changing the line thinks about rather
 * than by the schema section a key happens to live in: the schema puts the
 * LOID in `other` and the UNI MAC in `hardware`, which is where nobody looks
 * for them.
 */
const GROUPS = {
  line: ['GPON_SN', 'GPON_PLOAM_PASSWD', 'LOID', 'LOID_PASSWD', 'LOID_OLD', 'LOID_PASSWD_OLD',
    'GPON_KEEP_DISABLE', 'GPON_DYING_GASP', 'ODI_LASER_UNVERIFIED'],
  vlan: ['VLAN_CFG_TYPE', 'VLAN_MANU_MODE', 'VLAN_MANU_TAG_VID', 'VLAN_MANU_TAG_PRI', 'VLAN_MANU_OUTER_VID', 'VLAN_EAPOL_UNTAGGED',
    'RTK_DEVINFO_SPECVER', 'OMCI_MCAST_VID', 'SVLAN_TPID_8100'],
  identity: ['OMCI_VENDOR_PRODUCT_CODE', 'GPON_ONU_MODEL', 'ONU_HW_VERSION', 'ONU_VENDOR_ID', 'OMCI_SW_VER1', 'OMCI_SW_VER2', 'OMCC_VER',
    'OLT_SW_DOWNLOAD', 'OMCI_ACCEPT_REBOOT', 'OMCI_UNI_LOCK', 'OMCI_TCONT_ALLOC_UNSET',
    'OMCI_GEM_US_RATE'],
  /* Behind the Expert settings disclosure on the ONU identity subtab: keys
     that change how the stick presents itself to the OLT, for someone who has
     read what a native ONU reports. */
  expert: ['OMCI_UNKNOWN_ME_OK', 'OMCI_FIXED_ME', 'OMCI_VEIP', 'OMCI_VEIP_SLOT_ID', 'OMCI_PRIVATE_ME',
    'OMCI_POTS_PORTS', 'OMCI_POTS_SLOT_ID', 'OMCI_VOIP_LINE_REPORT'],
  network: ['LAN_IP_ADDR', 'LAN_SUBNET', 'LAN_ENABLE_IP2', 'LAN_IP_ADDR2', 'LAN_SUBNET2', 'LAN_ROUTES', 'ELAN_MAC_ADDR',
    'MGMT_VLAN', 'MGMT_VLAN_ADDR', 'HOST_PAUSE'],
  services: ['SYSLOG_SERVER', 'NTP_SERVER', 'POSIX_TZ_STRING', 'DNS_SERVERS', 'IGMP_SNOOPING', 'IGMP_PON_DROP', 'MLD_SNOOPING',
    'GPON_MCAST_DROP'],
  /* Drawn on System > Access, not on a Config subtab: it names the stick for
     this page and changes nothing the stick does. */
  system: ['ODI_DEVICE_NAME'],
};
/* Keys with a control of their own on their subtab, not a schema row there:
   HOST_AUTONEG and HOST_SERDES are never written by Save or Restore (hostlink.js
   runs a trial instead), and their schema rows are writable=never, so the daemon
   refuses them too. Kept off the Stock keys subtab as well: this image reads them. */
const OWN_CONTROL = ['HOST_AUTONEG', 'HOST_SERDES'];
/* Keys offered only on an image that can act on them: the daemon says so in
   the firmware answer (mgmt_vlan: the switch driver has the parameter; outer_vid: flash knows the key). Hidden
   everywhere else, not shown as stock keys either: the image does not read them. */
const GATED = { MGMT_VLAN: () => !!S.FW.mgmt_vlan, MGMT_VLAN_ADDR: () => !!S.FW.mgmt_vlan,
  VLAN_MANU_OUTER_VID: outerKnown };
const offered = (r) => !GATED[r.name] || GATED[r.name]();
/* Where a group is drawn: expert settings sit on the ONU identity subtab. */
const TAB_OF = { expert: 'identity', system: 'access' };
/* A key GROUPS does not name, by its schema section. */
const BY_SECTION = { gpon: 'line', vlan: 'vlan', omci: 'identity', lan: 'network', hardware: 'network' };

function groupOf(row) {
  for (const [g, keys] of Object.entries(GROUPS)) if (keys.includes(row.name)) return g;
  return BY_SECTION[row.section] || 'other';
}

/* The view that has the control of a key, as the address names it, or null on
   a firmware without the key. */
function viewOf(name) {
  const row = S.SCHEMA.find((r) => r.name === name);
  if (!row || !offered(row)) return null;
  if (OWN_CONTROL.includes(name)) return 'config/network';
  if (!imageAware() && row.common === 'yes' && row.section === 'accounts') return 'system/access';
  if (imageAware() ? !settingOf(name) : row.common !== 'yes') return 'config/stock';
  const g = groupOf(row);
  return g === 'system' ? 'system/access' : 'config/' + (TAB_OF[g] || g);
}

/*
 * What is not in sight at once: the rare keys (settings.tsv `rare`), folded at
 * the end of their subtab, and a key that does nothing now, because another one
 * is off, which is named under that one instead. Never a key that says something
 * now, see matters(), and a stored value is never left out.
 *
 * A rare row takes its place when the view opens (showConfig) and when its fold is
 * closed. In between it stays where it is, also when it is edited, saved or
 * undone, so no row moves or goes while somebody works on it.
 */
const OPEN = new Set();   /* the hosts whose fold is open */
const OUT = new Set();    /* the rare keys drawn above their fold */
let ASKED = null;         /* the key the address names */

const empty = (name) => S.VALUES[name] === undefined || S.VALUES[name] === '';
/* What confd sends empty while the built-in login is in force (identity_keys in
   src/routes.c), so an empty one may hold something. */
const WITHHELD = ['GPON_SN', 'GPON_PLOAM_PASSWD', 'ELAN_MAC_ADDR', 'GPON_ONU_MODEL', 'LOID', 'LOID_PASSWD', 'LOID_OLD',
  'LOID_PASSWD_OLD', 'ONU_HW_VERSION', 'ONU_VENDOR_ID', 'MAC_KEY', 'PON_VENDOR_ID', 'GPON_PLOAM_FORMAT'];
const withheld = (name) => S.VALUES[name] === '' && !!S.FW.defaultauth && WITHHELD.includes(name);
const isRare = (row) => (settingOf(row.name) || {}).rare === 'yes';
const fieldLabel = (key) => message('field.' + key + '.label', (S.META[key] || {}).label || key);
const labelOf = (row) => ((S.META[row.name] || {}).label || row.name).replace(' (experimental)', '');
const shortLabel = (row) => message('field.' + row.name + '.label', labelOf(row));

/* Where the page warns, or answers a save or a restore, about a key by name. */
const SAID_IN = ['#lc-finding', '#safe-text', '#fallback-text', '#err', '#saveout', '#restore-out'];
const matters = (row) => EDITS.has(row.name) || row.name === ASKED || withheld(row.name)
  || SAID_IN.some((id) => { const t = $(id).textContent; return t.includes(row.name) || t.includes(labelOf(row)) || t.includes(String(fieldLabel(row.name))); });
const isSet = (row) => !empty(row.name) && S.VALUES[row.name] !== settingOf(row.name).unset;

/* The VLAN keys are the question of that subtab (delivery.js), never left out. */
const leftOut = (row) => imageAware() && groupOf(row) !== 'vlan' && !!dependsUnmet(row) && empty(row.name) && !matters(row);

/* The rows of one subtab. */
function drawRows(host, rows) {
  const there = rows.filter((r) => !leftOut(r));
  const rare = there.filter(isRare);
  for (const r of rare) if (!OPEN.has(host.id) && (isSet(r) || matters(r))) OUT.add(r.name);
  const inFold = rare.filter((r) => !OUT.has(r.name));
  /* The rare ones after the others, so one that comes out moves none of them. */
  for (const r of [...there.filter((x) => !isRare(x)), ...rare.filter((x) => OUT.has(x.name))]) host.append(renderRow(r));
  if (!inFold.length) return;
  const fold = el('details', 'expert rare');
  fold.open = OPEN.has(host.id);
  fold.append(el('summary', null, trText('config.rarelyNeeded')`Rarely needed (${inFold.length})`), ...inFold.map((r) => renderRow(r)));
  fold.ontoggle = () => {
    if (fold.open) { OPEN.add(host.id); return; }
    /* Closed by hand: what was changed in it comes out, above it. */
    if (!OPEN.delete(host.id) || !inFold.some((r) => isSet(r) || matters(r))) return;
    renderAll();
    const next = host.querySelector('.rare > summary') || $('#f-' + inFold[0].name);
    if (next) next.focus();
  };
  host.append(fold);
}

/*
 * A Config view opens (app.js): the rare rows take their places again. `name` is
 * the key the address asks for: every fold it is in opens, and it gets the focus.
 */
function showConfig(name = null) {
  if (!S.SCHEMA.length) return;
  ASKED = name;
  OUT.clear();
  for (const r of S.SCHEMA) if (isRare(r) && r.name !== name && (isSet(r) || matters(r))) OUT.add(r.name);
  const asked = S.SCHEMA.find((r) => r.name === name);
  if (asked && isRare(asked)) {
    if (isSet(asked) || EDITS.has(name)) OUT.add(name); else OPEN.add('set-' + groupOf(asked));
  }
  if (S.SCHEMA.some((r) => groupOf(r) === 'expert' && settingOf(r.name) && (isSet(r) || matters(r)))) $('#expert').open = true;
  if (name) $('#filter').value = '';
  renderAll();
  if (name) focusKey(name);
}

function focusKey(name) {
  const row = document.querySelector(`.sub:not([hidden]) .setting[data-name="${name}"]`);
  for (let d = row && row.closest('details'); d; d = d.parentElement.closest('details')) d.open = true;
  /* A key with a control of its own has no row: the VLAN question, the host port. */
  let at = row ? row.querySelector('.s-control :is(input, select), .s-table :is(input, button)')
    : VLAN_SET.includes(name) ? $('#vlan-' + vlanPicked())
      : { HOST_AUTONEG: $('#hostlink-try'), HOST_SERDES: $('#hostlink-sd-mode') }[name];
  if (!at && row) { at = row; row.tabIndex = -1; }
  if (!at) return;
  at.focus({ preventScroll: true });
  (row || at).scrollIntoView({ block: 'center' });
}

/*
 * One line of help, and the rest behind a disclosure. The first sentence of
 * the meta.tsv help is what the key IS; everything after it, and the
 * settings.tsv note (why it costs what it does), is the reason, and belongs
 * one click away rather than in a paragraph on every row.
 *
 * The two files were written separately and some rows said the same thing in
 * both, which the page used to print twice. A sentence already said is not
 * said again.
 */
const sentences = (t) => String(t || '').split(/(?<=[.!?])\s+(?=[A-Z`(0-9])/).filter(Boolean);
const norm = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

function splitHelp(help, note) {
  const h = sentences(help);
  const seen = new Set(h.map(norm));
  const n = sentences(note).filter((s) => !seen.has(norm(s)));
  return { first: h[0] || '', rest: h.slice(1).join(' '), note: n.join(' ') };
}

/*
 * The stick's clock and NTP state, drawn under the NTP_SERVER field.
 *
 * The clock runs on UTC; the zone is the one the stick applied (the first line
 * of /etc/TZ, sent by confd as "tz"), so this line agrees with date and logread.
 * With no zone, or one this page cannot read, the times stay UTC as before.
 * Only the STANDARD offset of the string is used: a zone with daylight saving
 * rules (a name after the offset) is shown at its standard offset and the line
 * says so, because evaluating the rules is not worth the code here.
 *
 * `d` is the /api/ntp answer ({ now, ntp, tz }, ntp null while the stick has no
 * status file), `seen` is Date.now() when it arrived, `server` the stored
 * NTP_SERVER. Returns { clock, clockWarn, ntp, ntpWarn }. Pure, so make check
 * can drive it without a stick.
 */
const utcDate = (t) => new Date(t * 1000).toISOString().slice(0, 10);
const utcHms = (t) => new Date(t * 1000).toISOString().slice(11, 19);

/*
 * A POSIX TZ string to { name, east, dst }: `east` is seconds east of UTC (the
 * string has the opposite sign: BRT3 is UTC-3, ICT-7 is UTC+7, IST-5:30 is
 * UTC+5:30), `dst` is true when anything follows the offset. The name is three
 * or more letters, or <quoted>. null when it does not parse.
 */
function parseTz(tz) {
  const m = /^(?:([A-Za-z]{3,})|<([A-Za-z0-9+-]{3,})>)([+-]?)(\d{1,2})(?::(\d{1,2}))?(?::(\d{1,2}))?(.*)$/.exec(String(tz || ''));
  if (!m) return null;
  const h = Number(m[4]), mi = Number(m[5] || 0), se = Number(m[6] || 0);
  if (h > 24 || mi > 59 || se > 59) return null;
  const west = (h * 3600 + mi * 60 + se) * (m[3] === '-' ? -1 : 1);
  return { name: m[1] || m[2], east: -west || 0, dst: m[7] !== '' };
}

/* UTC+7, UTC-3, UTC+5:30, UTC+0. */
function utcLabel(east) {
  const a = Math.abs(east), h = Math.floor(a / 3600), mi = Math.floor((a % 3600) / 60), se = a % 60;
  const p = (n) => String(n).padStart(2, '0');
  return 'UTC' + (east < 0 ? '-' : '+') + h + (mi || se ? ':' + p(mi) : '') + (se ? ':' + p(se) : '');
}

const span = (abs) => (abs < 60 ? abs + ' s' : abs < 3600 ? trText('config.min')`${Math.round(abs / 60)} min`
  : abs < 172800 ? Math.round(abs / 3600) + ' h' : abs < 63115200 ? trText('config.days')`${Math.round(abs / 86400)} days`
  : trText('config.years')`${Math.round(abs / 31557600)} years`);

function ntpLine(d, seen, server) {
  const out = { clock: '', clockWarn: false, ntp: '', ntpWarn: false };
  const zone = parseTz(d && d.tz);
  /* The date and time of t as the stick shows it, and the label after it. */
  const east = zone ? zone.east : 0;
  const tag = zone ? zone.name : 'UTC';
  const ldate = (t) => utcDate(t + east);
  const lhms = (t) => utcHms(t + east);
  const now = Number(d && d.now);
  if (Number.isFinite(now) && now > 0) {
    const diff = Math.round(now - seen / 1000);
    const abs = Math.abs(diff);
    const gap = span(abs);
    out.clock = trText('config.stickClock')`Stick clock ${ldate(now)} ${lhms(now)} ${tag}`;
    if (zone) out.clock = joined([out.clock, ' (' + utcLabel(east), zone.dst ? trText('config.daylightSavingNotShown')`, daylight saving not shown` : '', '), ' + utcHms(now) + ' UTC']);
    out.clock = joined([out.clock, ', ']);
    if (abs < 2) out.clock = joined([out.clock, trText('config.matchesThisBrowser')`matches this browser`]);
    else out.clock = joined([out.clock, diff > 0 ? trText('config.clockAhead')`${gap} ahead of this browser` : trText('config.clockBehind')`${gap} behind this browser`]);
    /* Past a minute it is no rounding error: logs, certificates and the
       OLT's timestamps will not line up with anything. */
    if (abs > 60) { out.clockWarn = true; out.clock = joined([out.clock, trText('config.oneOfTheTwoClocks')`, one of the two clocks is wrong`]); }
  }
  const hm = (t) => (ldate(t) === ldate(now) ? '' : ldate(t) + ' ') + lhms(t).slice(0, 5) + ' ' + tag;
  const n = d && d.ntp;
  const num = (v) => (v !== '' && v !== undefined && Number.isFinite(Number(v)) ? Number(v) : null);
  if (!String(server || '').trim()) {
    out.ntp = trText('config.ntpIsOff')`NTP is off`;
  } else if (!n) {
    out.ntp = trText('config.noSyncYetTheTime')`No sync yet (the time service is starting, or the server is not answering)`;
    out.ntpWarn = true;
  } else if (n.event === 'unsync') {
    const last = num(n.last_sync);
    out.ntp = trText('config.lostSync')`Lost sync (${last ? trText('config.lastSync')`last sync ${hm(last)}` : trText('config.neverSynced')`never synced`})`;
    out.ntpWarn = true;
  } else {
    const at = num(n.last_sync) || num(n.time);
    const off = num(n.offset);
    out.ntp = trText('config.lastNtpSync')`Last NTP sync ${at ? hm(at) : trText('config.timeUnknown')`time unknown`}`;
    /* The first sync after a boot steps the clock from 1970: an offset of
       decades is "set the clock", not a correction worth printing to the
       microsecond. */
    if (off !== null && Math.abs(off) >= 60) out.ntp = joined([out.ntp, trText('config.setTheClockItWas')`, set the clock (it was ${span(Math.round(Math.abs(off)))} off)`]);
    else if (off !== null) out.ntp = joined([out.ntp, trText('config.correctedS')`, corrected ${Math.abs(off).toString()} s`]);
  }
  return out;
}

/* One shared timer, started with the first row: the rows are rebuilt on every
   render, so it looks the line up each time and does nothing while the
   Services subtab (or the whole tab) is hidden. */
let ntpTimer = 0, ntpTick = 0, ntpLast = null;
/* Draws the line from the last answer, moved on by the time since it arrived,
   so the clock ticks between polls and the gap to the browser stays what the
   answer said. */
function drawNtp() {
  const box = document.querySelector('#set-services .ntpinfo');
  if (!box || !ntpLast) return;
  const { d, seen } = ntpLast;
  const nowMs = Date.now();
  const server = S.VALUES.NTP_SERVER;
  const reading = () => ntpLine({ ...d, now: Number(d.now) + (nowMs - seen) / 1000 }, nowMs, server);
  const p = reading();
  box.textContent = '';
  const part = (text, warn) => { if (text) box.append(el('span', warn ? 's-warn' : null, text)); };
  if (p.clock) part(phrase(() => reading().clock), p.clockWarn);
  if (p.clock && p.ntp) box.append(document.createTextNode(' · '));
  if (p.ntp) part(phrase(() => reading().ntp), p.ntpWarn);
}
async function refreshNtp() {
  let d, seen;
  try { d = await get('/api/ntp'); seen = Date.now(); } catch (e) { d = null; }
  /* Looked up after the answer: the first call comes while the row is still
     being built, before it is on the page. */
  const box = document.querySelector('#set-services .ntpinfo');
  if (!box) return;
  ntpLast = d ? { d, seen } : null;
  box.textContent = '';
  drawNtp();
}
function startNtpTimer() {
  refreshNtp();
  if (ntpTimer || typeof setInterval !== 'function') return;
  ntpTimer = setInterval(() => {
    const box = document.querySelector('#set-services .ntpinfo');
    if (box && box.offsetParent !== null && !document.hidden) refreshNtp();
  }, 10000);
  /* The redraw alone: no request, so once a second costs the stick nothing. */
  ntpTick = setInterval(() => {
    const box = document.querySelector('#set-services .ntpinfo');
    if (box && box.offsetParent !== null && !document.hidden) drawNtp();
  }, 1000);
}

/* Set by the user turning the manual tag on, and taken by the first VLAN ID
   field still on the page once the filters are read: the one moment that
   field may fill itself in. A change can draw the rows more than once, so it
   is not taken at the draw itself. */
let FILL_VID = false;
const vidLocked = () => {
  const r = S.SCHEMA.find((x) => x.name === 'VLAN_MANU_TAG_VID');
  return !r || !!dependsUnmet(r);
};

/*
 * The stock key that holds the same value as an odi-only identity key, and
 * the value the stock firmware puts there when nobody set one. The image does
 * not read the stock keys, so a line that needs the value has none after a
 * move to it. The value is only offered: what the OLT reads never changes
 * without a save.
 */
const STOCK_TWIN = { ONU_HW_VERSION: ['HW_HWVER', 'RTL960x'], ONU_VENDOR_ID: ['PON_VENDOR_ID', 'RTKG'] };

/* [stock key, value] to offer for an empty key, or null. */
function stockOffer(row, raw) {
  const [key, placeholder] = STOCK_TWIN[row.name] || [];
  /* A stock-based image reads its own key: there is nothing to copy. */
  const v = key && imageAware() && S.VALUES[key];
  if (raw || !v || !v.trim() || v === placeholder || valueProblem(row, v)) return null;
  /* An empty vendor id is already answered with the start of the serial number. */
  if (row.name === 'ONU_VENDOR_ID' && String(S.VALUES.GPON_SN || '').startsWith(v)) return null;
  return [key, v];
}

/* What an empty field says: what the image does without a value, where the
   schema knows it, and the range. */
function emptyText(row, set, meta) {
  if (withheld(row.name)) return trText('config.notShownUntilTheReboot')`not shown until the reboot`;
  const range = (meta.range || '').replace('-', '–');
  if (!set || !set.empty) return range;
  const sn = snFromHex(S.VALUES.GPON_SN || '') || S.VALUES.GPON_SN;
  const id = row.name === 'ONU_VENDOR_ID' && snToHex(sn) ? sn.slice(0, 4) + ', ' : '';
  return trText('config.empty')`empty: ${id}${set.empty}${range && ` (${range})`}`;
}

function renderValue(row, raw, readonly = false) {
  const box = el('div', 's-field');
  const meta = S.META[row.name] || {};
  const set = settingOf(row.name);

  /* What to PUT IN THE FIELD: the pending edit if there is one, otherwise the
     device value. `raw` stays the comparison baseline throughout.

     Keeping edits in a Map outside the DOM is what lets a tab switch or a
     filter keystroke rebuild the rows without losing them -- but only if the
     rebuild reads the Map back. A value the user cannot see is a value they
     cannot check. */
  /* An absent key the image gives a value of its own (settings.tsv `unset`)
     shows that value, as what is in effect. It is still the baseline only as
     absent: choosing it again stores nothing. */
  const fallback = (raw === undefined || raw === '') && set && set.unset ? set.unset : undefined;
  const shown = EDITS.has(row.name) ? EDITS.get(row.name) : (fallback !== undefined ? fallback : raw);

  /* Never-writable keys get no control at all. The refusal is enforced in the
     daemon twice over, but not offering the field is the honest presentation.
     Nor do the stock keys, on an image that says which keys it reads, nor a
     key that is written together with another one (LOID_OLD follows LOID). */
  /* A key the firmware ignores right now shows no value either: whatever it
     holds does nothing, and a stale or odd one only invites a fix nobody
     needs. The stored value is under Details, for when the mode changes. */
  if (dependsUnmet(row) && !readonly) {
    box.append(el('span', 's-ro', trText('config.notUsedInThisMode')`Not used in this mode`));
    return box;
  }
  if (row.writable === 'never' || readonly || (set && set.pair)) {
    box.append(withheld(row.name) ? el('span', 's-ro', trText('config.notShownUntilTheReboot')`not shown until the reboot`) : el('span', 's-ro mono', shown === undefined ? trText('config.notSet')`(not set)`
      : shown === '' ? trText('common.empty')`(empty)` : shown));
    return box;
  }

  /* OMCI_FIXED_ME and LAN_ROUTES are tables, not strings. The editor hands
     back the key's text after each edit; what a pending edit is stays decided
     here. */
  /* confd sends the entries empty while the built-in login is in force, also past
     the password step on a safe-mode boot. An empty table would say there are none,
     and one row added and saved would replace the ones the stick holds. */
  if (row.type === 'fixedme' && raw === '' && S.FW && S.FW.defaultauth) {
    box.append(el('span', 's-ro', trText('config.notShownUntilTheRebootMore')`Not shown until the reboot`));
    return box;
  }
  if (row.type === 'fixedme' || row.type === 'routes') {
    const editor = row.type === 'routes' ? renderRoutesEditor : renderFixedMeEditor;
    const ed = editor(shown, (v) => {
      const same = v === raw || (raw === undefined && v === '');
      if (same) EDITS.delete(row.name); else EDITS.set(row.name, v);
      ed.classList.toggle('changed', !same);
      document.dispatchEvent(new Event('edits-changed'));
    });
    ed.classList.toggle('changed', EDITS.has(row.name));
    box.append(ed);
    box.classList.add('s-table');
    return box;
  }

  let input;
  if (meta.options) {
    input = el('select');
    for (const pair of meta.options.split('|')) {
      const eq = pair.indexOf('=');
      const o = el('option', null, message('field.' + row.name + '.option.' + pair.slice(0, eq), pair.slice(eq + 1)));
      o.value = pair.slice(0, eq);
      input.append(o);
    }
    /* A value the device holds that is not in the option list must still be
       selectable, or opening the page would silently propose changing it.
       A key with NO value shows what the image does without it (settings.tsv
       `unset`, required for every key with options); only a key the image
       does not describe can still read "(not set)". */
    if (raw === undefined || raw === '') {
      if (fallback === undefined) {
        const o = el('option', null, trText('config.notSet')`(not set)`);
        o.value = '';
        input.append(o);
      }
    } else if (![...input.options].some((o) => o.value === raw)) {
      const o = el('option', null, trText('config.currentNotAListedValue')`${raw} (current, not a listed value)`);
      o.value = raw;
      input.append(o);
    }
    if (shown !== raw && ![...input.options].some((o) => o.value === shown)) {
      const o = el('option', null, shown);
      o.value = shown;
      input.append(o);
    }
    /* Unset is the empty option: a select given undefined shows nothing. */
    input.value = shown === undefined ? '' : shown;
  } else {
    input = el('input');
    input.type = 'text';
    input.value = shown === undefined ? '' : shown;
    input.spellcheck = false;
    input.autocomplete = 'off';
    if (row.type === 'int') input.inputMode = 'numeric';
    if (row.type !== 'string' && row.type !== 'hostport' && row.type !== 'ascii14' && row.type !== 'ascii4' && row.type !== 'tzstr' && !/^str\d+$/.test(row.type)) input.classList.add('mono');
    setAttr(input, 'placeholder', emptyText(row, set, meta));
  }
  input.id = 'f-' + row.name;
  input.dataset.name = row.name;
  /* Anything else on this row that has to follow the field as it is typed
     registers here, rather than adding a second listener: one handler means no
     ordering to get wrong, and the DOM stub in scripts/web-check.mjs only has
     to model the one. */
  let follow = null;
  /* Back to the stored value, for this one field: Discard in the save bar
     drops every edit at once. */
  const undo = el('button', 'quiet s-undo', trText('config.undo')`Undo`);
  undo.type = 'button';
  setAttr(undo, 'title', trText('config.backToTheStoredValue')`Back to the stored value`);
  setAttr(undo, 'aria-label', trText('config.undoTheChangeTo')`Undo the change to ${fieldLabel(row.name)}`);
  undo.hidden = !EDITS.has(row.name);
  undo.onclick = () => {
    EDITS.delete(row.name);
    if (gatesOthers(row.name)) dropIgnoredEdits();
    renderAll();
    const again = $('#f-' + row.name);
    if (again) again.focus();
    document.dispatchEvent(new Event('edits-changed'));
  };
  /* The switch above the rows says it once; a value typed here is out of its sight on a phone. */
  const untold = el('div', 's-aside s-warn', trText('config.theOltWillNotSee')`The OLT will not see this value: the stick reports the image defaults. To change that, use "Report the stored identity" at the top of this page.`);
  untold.hidden = !EDITS.has(row.name);
  input.oninput = input.onchange = () => {
    const vidWasLocked = gatesOthers(row.name) && vidLocked();
    /* A serial number typed or pasted as 16 hex digits becomes the form the
       stick stores, in the field, so what is saved is what is shown. */
    const sn = row.type === 'gponsn' ? snFromHex(input.value) : null;
    if (sn) input.value = sn;
    const v = input.value;
    const same = v === (raw === undefined ? '' : raw) || (fallback !== undefined && v === fallback);
    if (same) EDITS.delete(row.name); else EDITS.set(row.name, v);
    input.classList.toggle('changed', !same);
    undo.hidden = same;
    untold.hidden = same;
    validateInput(row, input);
    if (follow) follow(v);
    /* A key others depend on locks or unlocks them: redraw, and keep the
       focus on the control that was changed. */
    if (gatesOthers(row.name)) {
      if (vidWasLocked && !vidLocked()) FILL_VID = true;
      dropIgnoredEdits();
      renderAll();
      const again = $('#f-' + row.name);
      if (again) again.focus();
    }
    /* An event, not an import of save.js: config renders the fields and save
       owns the bar, and importing each other would make that a cycle. */
    document.dispatchEvent(new Event('edits-changed'));
  };
  /* Why a value is refused, in words under the field. The red border and a
     tooltip were all there was, and a tooltip needs a mouse held over the
     field: on a phone, or with the cursor elsewhere, Save was greyed out with
     no reason in sight (odi-oss#457). */
  const why = el('div', 's-aside s-warn s-why');
  why.id = 'why-' + row.name;
  why.hidden = true;
  input.why = why;
  input.classList.toggle('changed', EDITS.has(row.name));
  validateInput(row, input);
  box.append(input, undo, why);
  if (!reportedNow(row.name)) box.append(untold);

  /* The rows left out until this one is on. */
  const more = gatesOthers(row.name) ? S.SCHEMA.filter((r) => settingOf(r.name) && offered(r) && leftOut(r)
    && S.META[r.name].depends.split('&').some((c) => c.split('=')[0] === row.name)) : [];
  if (more.length) box.append(el('div', 's-aside', trText('config.moreSettingsWhenItIs')`More settings when it is on: ${phrase(() => more.map((r) => `${shortLabel(r)} (${r.name})`).join(', '))}.`));

  /* The OMCI_CUSTOM_* masks decode to the plugins the image will load, on
     every keystroke: the point is to see what a value DOES before saving it.
     Upstream has had an open issue since 2022 asking what OMCI_CUSTOM_RDP=4
     means, and the answer is one line this device could always have printed. */
  if (decodeMask(row.name, '0')) {
    const bits = el('div', 's-aside bits mono');
    const paint = (v) => {
      const d = decodeMask(row.name, v);
      bits.textContent = '';
      if (String(v ?? '').trim() === '') { bits.append(el('div', null, trText('config.notSetMore')`not set`)); return; }
      if (!d) { bits.append(el('div', null, trText('config.notANumber')`not a number`)); return; }
      if (!d.n) { bits.append(el('div', null, trText('config.noFeaturesEnabled')`no features enabled`)); return; }
      for (const b of d.known)
        bits.append(el('div', null, '0x' + b.bit.toString(16) + '  ' + b.names.join(', ')));
      for (const b of d.unknown)
        bits.append(el('div', 'unknownbit',
          trText('config.0xNoPluginInThis')`0x${b.toString(16)}  no plugin in this image, does nothing`));
    };
    paint(shown);
    follow = paint;
    box.append(bits);
  }

  /* The serial number as 16 hex digits, the form on the label of an ISP
     modem, beside the form the stick stores; it follows the field. */
  if (row.type === 'gponsn') {
    const aside = el('div', 's-aside');
    const paint = (v) => {
      const hex = snToHex(v);
      setText(aside, hex ? trText('config.inHex')`In hex: ${hex}` : trText('config.alsoTakesThe16Hex')`Also takes the 16 hex digits of a modem ID`);
    };
    paint(input.value);
    follow = paint;
    box.append(aside);
  }

  const offer = stockOffer(row, raw);
  if (offer) {
    const aside = el('div', 's-aside');
    const use = el('button', 'chip', trText('config.useThisValue')`Use this value`);
    use.type = 'button';
    use.onclick = () => { input.value = offer[1]; input.oninput(); input.focus(); };
    aside.append(el('span', null, trText('config.theStockFirmwareHas')`The stock firmware has `), el('span', 'mono', offer[1]), el('span', null, trText('config.forThis')` for this (${offer[0]}). `), use);
    aside.append(el('div', null, trText('config.aLineThatAlreadyWorks')`A line that already works does not need it. ${identitySwitchOn()
      ? trText('config.theOltReadsItOnce')`The OLT reads it once it is saved and applied.`
      : trText('config.theOltIsToldA')`The OLT is told a saved value only while the stick reports the stored identity: that is off now, see the top of this page.`}`));
    follow = (v) => { aside.hidden = v !== ''; };
    follow(input.value);
    box.append(aside);
  }

  /* The VLAN ID offers the VLANs the tag filters of the OLT (ME 84) allow, as
     a list the field still takes any other value beside (odi-ui#120). With
     the manual tag the VID goes on the fibre side and no class 171 table is
     applied, so the class 84 VID is the value this field wants, or the one of
     the outer VLAN when the stick adds that. It is filled
     in only right after the user turned the manual tag on, while
     nothing is stored or typed and the filters name exactly one VID, as an
     edit like any other: loading the page or Discard fills in nothing, and a
     stored value is never changed. */
  if (row.name === (twoTags(vlanPicked()) ? 'VLAN_MANU_OUTER_VID' : 'VLAN_MANU_TAG_VID')) {
    const list = el('datalist');
    list.id = 'vids-' + row.name;
    input.setAttribute('list', list.id);
    const aside = el('div', 's-aside');
    aside.hidden = true;
    box.append(list, aside);
    filterVidsOnce().then((vids) => {
      /* A row drawn again meanwhile has its own field and its own wait. */
      if (input.isConnected === false) return;
      const mayFill = FILL_VID;
      FILL_VID = false;
      if (!vids.length) return;
      for (const v of vids) {
        const o = el('option');
        o.value = v;
        list.append(o);
      }
      setText(aside, vids.length === 1
        ? trText('config.allowedVlan')`The OLT allows VLAN ${vids[0]} (VLAN filter, ME 84).`
        : trText('config.allowedVlans')`The OLT allows VLANs ${vids.join(', ')} (VLAN filter, ME 84).`);
      aside.hidden = false;
      if (mayFill && vids.length === 1 && (raw === undefined || raw === '') && !EDITS.get(row.name) && input.value === '') {
        input.value = vids[0];
        input.oninput();
      }
    });
  }

  /* PLOAM and friends store the hex of an ASCII string; show the readable form
     beside the field it is stored in. */
  if (row.type === 'hexascii' || row.type === 'hex20') {
    const txt = hexAscii(raw);
    /* A PLOAM password shorter than 10 octets is padded with zero bytes, as in
       44454641554c54000000: read the text before the padding. */
    const unpadded = txt === null && raw ? String(raw).replace(/(00)+$/, '') : '';
    const padTxt = unpadded && unpadded.length < String(raw).length ? hexAscii(unpadded) : null;
    box.append(el('div', 's-aside', txt !== null ? trText('config.readsAs')`Reads as “${txt}”`
      : padTxt !== null ? trText('config.readsAsPaddedWithZero')`Reads as “${padTxt}”, padded with zero bytes` : trText('config.notPrintableAscii')`Not printable ASCII`));
  }

  /* A stored server that fails the rule now (a route, an address or the DNS
     servers changed after it was saved) is not refused, only said. */
  const stale = serverWarning(row.name);
  if (stale) box.append(el('div', 's-aside s-warn', trText('config.theSavedValueCannotBe')`The saved value cannot be used now. ${stale}`));

  /* The VLAN address the stick turned off by itself: a management address was
     changed after the VLAN was saved. */
  const vlanStale = mgmtVlanWarning(row.name);
  if (vlanStale) box.append(el('div', 's-aside s-warn', vlanStale));

  /* The VLAN the stick keeps off because the OLT uses its VID for a service. */
  const vlanHeld = mgmtVlanSuspended(row.name);
  if (vlanHeld) box.append(el('div', 's-aside s-warn', vlanHeld));

  /* The clock line is filled in from /api/ntp once the row is on the page. */
  if (row.name === 'NTP_SERVER') {
    box.append(el('div', 's-aside ntpinfo', trText('config.readingTheStickClock')`Reading the stick clock…`));
    startNtpTimer();
  }
  return box;
}

/* One setting: label and help on the left, the control and its cost on the right. */
function renderRow(row, readonly) {
  const meta = S.META[row.name] || {};
  const set = settingOf(row.name);
  const prov = provenance(row, S.VALUES[row.name]);
  const from = prov?.from === 'image default' ? trText('config.imageDefault')`image default`
    : prov?.from === 'baseline' ? trText('config.baseline')`baseline` : '';
  const previous = prov?.was === '' ? trText('common.empty')`(empty)` : prov?.was;
  const wrap = el('div', 'setting');
  wrap.dataset.name = row.name;

  const left = el('div', 's-label');
  const name = el('label', 's-name', fieldLabel(row.name));
  const unmet = dependsUnmet(row);
  if (!(row.writable === 'never' || readonly || (set && set.pair) || unmet)) name.htmlFor = 'f-' + row.name;

  /* The help sits behind the ? by the name.
  The ? opens the one-line help, with the long reason still one more click away under Details. */
  const helpText = splitHelp(meta.help, set && set.note);
  for (const part of ['first', 'rest', 'note']) {
    if (helpText[part]) helpText[part] = message('field.' + row.name + '.' + part, helpText[part]);
  }
  const helpBox = el('div', 's-helpbox');
  helpBox.id = 'help-' + row.name;
  const helpButton = createHelpToggle(helpBox, fieldLabel(row.name));
  const title = el('div', 's-title');
  title.append(name, helpButton, el('span', 's-key mono', row.name));
  left.append(title, helpBox);

  /* The things that are wrong NOW stay visible: a value the firmware is
     currently ignoring is not a detail. */
  if (row.name === 'LAN_IP_ADDR' && S.FW.lanip_override) {
    left.append(el('p', 's-warn', trText('config.ignoredWhileEtcConfigLan')`Ignored while /etc/config/lan-ip exists: that file sets the address, with a /24 mask.`));
  }
  /* omcid moves the VEIP to the slot only while OMCI_CUSTOM_ME has bit 0x100,
     as the stock firmware does, and that key is on the read-only Stock keys
     tab: without the bit this field saves a value that does nothing. */
  if (row.name === 'OMCI_VEIP_SLOT_ID') {
    const me = Number(S.VALUES.OMCI_CUSTOM_ME);
    if (!(me & 0x100)) {
      left.append(el('p', 's-warn', trText('config.hasNoEffectYetOmci')`Has no effect yet: OMCI_CUSTOM_ME (${Number.isFinite(me) ? me : trText('config.notSetMore')`not set`}) does not have bit 256 (0x100), so the VEIP stays in slot 6. Over ssh: flash set OMCI_CUSTOM_ME ${(Number.isFinite(me) ? me : 0) | 0x100}, then Apply now.`));
    }
  }
  /* omcid builds its rules from the override and leaves the attribute as the
     OLT wrote it, where the stock firmware writes the code over it. So the
     OMCI tab and `omcicli mib get 84` keep showing the old FwdOp, which reads
     as "not applied" to anyone following a guide for the stock firmware. Said
     by the row while a value is stored, on the image that behaves this way. */
  if (row.name === 'RTK_DEVINFO_SPECVER' && imageAware() && S.VALUES[row.name]) {
    left.append(el('p', 's-help', trText('config.theOmciTabAndOmcicli')`The OMCI tab and omcicli mib get 84 keep showing the FwdOp the OLT set (0x10, for example): the override changes how frames are forwarded, not that value. To see it in force: omcli vlan over ssh, or pon/omcli_vlan.txt in the diagnostics bundle (System, Download diagnostics).`));
  }
  if (unmet) {
    left.append(el('p', 's-help', trText('config.notEditableNowTheFirmware')`Not editable now: the firmware ignores this key unless ${joined(unmet, trText('common.and')` and `)}. Change that first.`));
  }

  const more = [];
  if (helpText.rest) more.push(['', helpText.rest]);
  if (helpText.note) more.push(['', helpText.note]);
  if (set && set.pair) more.push([trText('config.writtenWith')`Written with`, trText('config.editThatOne')`${set.pair}: edit that one.`]);
  if (meta.options) {
    more.push([trText('config.accepts')`Accepts`, meta.options.split('|').map((p) => p.slice(0, p.indexOf('='))).join(', ')]);
  }
  /* Who reads the key. Useful even where the timing is unknown, and it is
     what the apply class was derived from. */
  const rd = imageAware() ? (set ? set.reader : '') : (S.CONS[row.name] || {}).readers;
  if (rd) more.push([trText('config.readBy')`Read by`, rd.split(',').map((x) => x.trim()).join(', ')]);
  if (set && set.unset && (S.VALUES[row.name] === undefined || S.VALUES[row.name] === '')) {
    more.push([trText('config.stored')`Stored`, trText('config.notSetTheImageUses')`not set (the image uses ${set.unset})`]);
  }
  if (unmet && S.VALUES[row.name] !== undefined) {
    more.push([trText('config.stored')`Stored`, trText('config.usedAgainOnce')`${S.VALUES[row.name] === '' ? trText('common.empty')`(empty)` : S.VALUES[row.name]} (used again once ${joined(unmet, trText('common.and')` and `)})`]);
  }
  if (prov && prov.was !== undefined) more.push([trText('config.was')`Was`, trText('config.previousValue')`${previous} (${from})`]);
  if (helpText.first) helpBox.append(el('p', 's-help', helpText.first));
  if (more.length) {
    const d = el('details', 's-more');
    d.append(el('summary', null, trText('page.details')`Details`));
    const dl = el('dl');
    for (const [k, v] of more) {
      if (k) dl.append(el('dt', null, k));
      dl.append(el('dd', k ? null : 'wide', v));
    }
    d.append(dl);
    helpBox.append(d);
  }
  /* Nothing to say: no ? at all, and no empty box for Full help to open. */
  if (!helpText.first && !more.length) {
    helpButton.hidden = true;
    helpBox.hidden = true;
  }
  wrap.append(left);

  /* The control and its tags on one line: the tags sit to the right of the field. The `.cost-text` shows its bars only,
  since the legend above the rows names each one. A screen reader still gets the full text from the aria-label, and
  where there is no legend or no hover to show the title (a phone, a touch screen) style.css shows the words again. */
  const right = el('div', 's-control');
  const fieldWithTags = el('div', 's-fieldline');
  const field = renderValue(row, S.VALUES[row.name], readonly);
  /* A table editor (OMCI_FIXED_ME, LAN_ROUTES) goes under the row, across both columns, and an empty field
  holds its place here, so its tags stand in the same column as every other row, level with the name. */
  const isTable = field.classList.contains('s-table');
  fieldWithTags.append(isTable ? el('div', 's-field') : field);
  const tags = el('div', 's-tags');
  const addCostIcon = (cls, text) => {
    const badge = costBadge(cls, text);
    badge.classList.add('icon-only');
    badge.setAttribute('role', 'img');
    setAttr(badge, 'aria-label', bound(badge, 'title') || text || CLASS_LABEL[cls] || cls);
    tags.append(badge);
  };
  if (imageAware()) {
    /* The apply class this image gives the key: what saving it costs.
    None on a key written with its pair: it is not edited here, so it has no save of its own to cost. */
    if (set && !set.pair) addCostIcon(set.apply);
  } else {
    const ap = applyOf(row);
    if (ap === 'restart:omci') addCostIcon('internet', trText('config.restartsOmci')`Restarts OMCI`);
    if (ap === 'reboot') addCostIcon('reboot');
  }
  if (row.writable === 'never') tags.append(el('span', 'tag', trText('config.neverWritten')`Never written`));
  if (row.writable === 'identity' && !readonly) {
    const t = el('span', 'tag identity', trText('config.identity')`Identity`);
    setAttr(t, 'title', trText('config.theOltRecognisesThisOnu')`The OLT recognises this ONU by this key. Saving a change asks you to confirm first.`);
    tags.append(t);
  }
  if (prov && !unmet) {
    const t = el('span', 'tag ' + prov.cls, prov.label === 'image default' ? trText('config.default')`Default` : trText('config.changed')`Changed`);
    setAttr(t, 'title', prov.was === undefined ? trText('config.unchangedTheValueThisImage')`Unchanged: the value this image ships with.`
      : trText('config.previousSource')`${from}: ${previous}`);
    tags.append(t);
  }
  if (tags.children.length) fieldWithTags.append(tags);
  right.append(fieldWithTags);
  wrap.append(right);
  if (isTable) wrap.append(field);
  return wrap;
}

/*
 * `sections` groups the rows under their schema section headings; the
 * editable subtabs are already grouped, so only the stock list uses it.
 */
function renderConfig(hostSel, rows, filter, sections = false, readonly = false) {
  const host = $(hostSel);
  host.textContent = '';
  /* A read-only list is for scanning, so it is drawn dense. */
  host.classList.toggle('compact', readonly);
  const f = (filter || '').toLowerCase();
  const bySection = {};

  const match = (row) => row.name.toLowerCase().includes(f) || ((S.META[row.name] || {}).label || '').toLowerCase().includes(f) || String(fieldLabel(row.name)).toLowerCase().includes(f);
  for (const row of rows) {
    if (f && !match(row) && !row.section.includes(f)) continue;
    (bySection[sections ? row.section : ''] ||= []).push(row);
  }
  for (const name of Object.keys(bySection).sort()) {
    if (sections) host.append(el('h3', 'sec', name));
    if (sections) for (const row of bySection[name]) host.append(renderRow(row, readonly));
    else drawRows(host, bySection[name]);
  }
  /* The same words may name a setting on another subtab, also a folded one. */
  const there = f && hostSel === '#sections' && imageAware() ? S.SCHEMA.filter((r) => settingOf(r.name) && match(r) && viewOf(r.name)) : [];
  if (there.length) {
    const p = el('p', 's-found', trText('config.onAnotherTab')`On another tab: `);
    there.forEach((r, i) => {
      const a = el('a', null, phrase(() => `${shortLabel(r)} (${r.name})`));
      a.href = `#${viewOf(r.name)}/${r.name}`;
      if (i) p.append(document.createTextNode(', '));
      p.append(a);
    });
    host.append(p);
  }
  if (!Object.keys(bySection).length && !there.length && f) host.append(el('p', 'hint', trText('config.noKeyMatches')`No key matches “${filter}”.`));
}

/* The cost legend, once, above the subtabs' content. */
function renderLegend() {
  const host = $('#legend');
  host.textContent = '';
  if (!imageAware()) return;
  host.append(el('span', 'legend-lead', trText('config.ifChanged')`If changed:`));
  for (const c of ['live', 'restart', 'internet', 'reboot']) {
    const s = el('span', 'legend-item');
    s.append(costBadge(c), textNode(CLASS_MEANS[c]));
    host.append(s);
  }
}

/* Subtab labels carry the number of pending edits on that subtab, so a change
   typed two subtabs ago is not forgotten. */
function markPending() {
  const counts = {};
  for (const k of EDITS.keys()) {
    const row = S.SCHEMA.find((r) => r.name === k);
    if (!row) continue;
    const g0 = imageAware() && !settingOf(k) ? 'stock' : groupOf(row);
    const g = TAB_OF[g0] || g0;
    counts[g] = (counts[g] || 0) + 1;
  }
  for (const b of document.querySelectorAll('#p-config [role=tab], #p-system [role=tab]')) {
    let n = b.querySelector('.pending');
    const c = counts[b.dataset.sub] || 0;
    if (!c) { if (n) n.remove(); continue; }
    if (!n) { n = el('span', 'pending'); b.append(n); }
    setText(n, String(c));
    setAttr(n, 'title', trText('config.unsaved')`${c} unsaved`);
  }
}

/* The header and the tab title carry ODI_DEVICE_NAME when it holds text, and
   the fixed words of index.html when it is empty, unset or only spaces. Set
   through textContent, so the value is text and never markup. The title goes
   through status.js, which keeps its No answer prefix in front of it.
   index.html ships the header empty and the title as ODI, so the fixed words
   never show before the saved name arrives. */
const DEVICE_TEXT = 'ODI DFP-34X-2C2';

function renderDeviceName() {
  const name = String((S.VALUES || {}).ODI_DEVICE_NAME || '').trim();
  const text = name || DEVICE_TEXT;
  const head = document.querySelector('header.top .device');
  if (head) setText(head, text);
  setTitle(text);
}

/* Without values (the first request failed) the fixed words are shown, so the
   header is never left empty. */
function renderDeviceNameFallback() { renderDeviceName(); }

/* Config > VLAN with its question on top (delivery.js), in place of the rows of
   the keys that answer it. */
function renderVlan(rows) {
  const host = $('#set-vlan');
  host.textContent = '';
  const taken = renderDelivery(host, (name) => { const r = rows.find((x) => x.name === name); return r && renderRow(r); },
    (fillVid) => { if (fillVid) FILL_VID = true; renderAll(); });
  drawRows(host, rows.filter((r) => !taken.includes(r.name)));
}

function renderAll() {
  renderDeviceName();
  const filter = $('#filter').value;
  renderLegend();

  const editable = (imageAware()
    ? S.SCHEMA.filter((r) => settingOf(r.name))
    : S.SCHEMA.filter((r) => r.common === 'yes' && r.section !== 'accounts'))
    .filter((r) => !OWN_CONTROL.includes(r.name) && offered(r));
  const groups = {};
  for (const r of editable) (groups[groupOf(r)] ||= []).push(r);
  /* In the order GROUPS lists them: the order someone reads a line in. */
  const rank = (r) => { const i = (GROUPS[groupOf(r)] || []).indexOf(r.name); return i < 0 ? 99 : i; };
  for (const g of Object.values(groups)) g.sort((a, b) => rank(a) - rank(b));
  for (const g of ['line', 'vlan', 'identity', 'expert', 'network', 'services', 'other']) {
    if (g === 'vlan' && hasCard()) renderVlan(groups.vlan);
    else renderConfig('#set-' + g, groups[g] || [], '');
  }
  $('#st-config-other').hidden = !(groups.other || []).length;
  renderConfig('#set-system', groups.system || [], '');
  $('#name-block').hidden = !(groups.system || []).length;
  /* The disclosure is offered only where this image reads an expert key, and
     is held open while one has a pending edit, so a change is never hidden. */
  const xp = $('#expert');
  xp.hidden = !(groups.expert || []).length;
  if ((groups.expert || []).some((r) => EDITS.has(r.name))) xp.open = true;

  if (imageAware()) {
    /* The keys this image reads, editable with their apply class; everything
       else is the stock firmware own store, shown read-only on its own subtab
       and kept whole in backups and restores. */
    renderConfig('#sections', S.SCHEMA.filter((r) => !settingOf(r.name) && !OWN_CONTROL.includes(r.name) && offered(r)),
      filter, true, true);
    /* The device-login keys are the stock firmware accounts; this image
       logs in as root with SSH keys, so the section is not offered. */
    $('#device-login').hidden = true;
    setText($('#advanced-deck'), trText('config.keysOnlyTheStockFirmware')`Keys only the stock firmware reads, shown read-only. They stay because the config partition is shared with the other slot.`);
  } else {
    /* No settings table: every key offered, as before it existed. The account
       keys are the stock SSH login, so they live on System > Access. */
    renderConfig('#accounts', S.SCHEMA.filter((r) => r.common === 'yes' && r.section === 'accounts'), '');
    renderConfig('#sections', S.SCHEMA.filter(offered), filter, true);
    setText($('#st-config-stock'), trText('config.allKeys')`All keys`);
    setText($('#advanced-deck'), trText('config.everyKeyTheDeviceStores')`Every key the device stores, editable.`);
  }
  markPending();
}

export { showConfig, viewOf, renderDeviceNameFallback, forgetFilterVids, ntpLine, parseTz, renderValue, renderConfig, renderAll, renderRow, splitHelp, groupOf, markPending, GROUPS, OWN_CONTROL };
