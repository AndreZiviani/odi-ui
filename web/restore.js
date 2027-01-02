/*
 * Restore a configuration backup.
 *
 * Settings have no daemon route of their own. The browser reads the file, parses
 * it, and replays it through /api/config -- the same path the Config tab writes
 * through, which already validates every value against the schema, refuses the
 * SerDes keys, demands _confirm=identity for the nine that the line
 * authenticates on, and reads every write back. A dedicated restore endpoint
 * taking a whole XML file would be a way around all of that, and the one key it
 * would let through unchecked is LAN_SDS_MODE -- which is the key that takes
 * ssh and this page with it.
 *
 * It also means a restore is reviewable. The file is diffed against what the
 * device holds and nothing is written until the differences have been shown.
 *
 * The other files a backup carries (backupfiles.js) are written whole, one at a
 * time, and only the ticked ones of the names confd knows.
 */

import { $, el, ask, send } from './dom.js';
import {
  S, readValues, IDENTITY_SWITCH, imageAware, settingOf, vlanRisk, waitingVlanRisk, leavesOltRules, vlanChoice,
  OWN_LINE, OWN_KEYS, OWN_OFF_RISK, ownOn, ownGoesOff,
} from './state.js';
import { renderAll } from './config.js';
import { copyDeps } from './firmware.js';
import { renderIdentitySwitch, offer, applyOmci, omciCost, UNREAD } from './save.js';
import { installedRules } from './services.js';
import { valueProblem, restoreSizeProblem } from './validate.js';
import { isNetKey, netaddrActive, startTrial } from './netaddr.js';
import { isEncrypted, encryptBackup, decryptBackup } from './crypto.js';
import { nameOf, parseFiles, whichStick, planFiles, renderFiles, writeFile, calibrationQuestion, foreignQuestion } from './backupfiles.js';

/*
 * `flash all` prints the config store as <Value Name="X" Value="Y"/> nested in
 * <Dir> elements. Parsed with a regex rather than DOMParser on purpose: the
 * device emits table rows as sibling <Dir> blocks distinguished by an XML
 * COMMENT (<!--index=1-->), which no XML parser will hand back, and the
 * flat name=value view is all a restore needs.
 */
function parseBackup(text) {
  const out = new Map();
  const re = /<Value\s+Name="([^"]+)"\s+Value="([^"]*)"\s*\/>/g;
  let m;

  while ((m = re.exec(text))) {
    /* Later wins: `flash all` prints hs then cs, and a key present in both is
       the cs one the device actually serves from /api/values. */
    out.set(m[1], m[2]);
  }
  return out;
}

/*
 * The switch files a backup records, as name -> boolean. They are files on the
 * stick, not keys, so /api/backup writes each as its own XML comment line,
 * `<!-- odi-switch omci-identity.on=on -->`: parseBackup above only matches
 * <Value .../> elements, so an older page (and anything else that reads the
 * flash output) skips the line, and a file from before the line existed simply
 * yields an empty map, which leaves the switch alone. Only names this page
 * sets are accepted, and only the exact words on and off.
 */
function parseSwitches(text) {
  const out = new Map();
  const re = /<!--\s*odi-switch\s+([A-Za-z0-9._-]+)=(on|off)\s*-->/g;
  let m;

  while ((m = re.exec(text))) {
    if (m[1] === IDENTITY_SWITCH) out.set(m[1], m[2] === 'on');
  }
  return out;
}

/* What the schema says we may write, and what it costs. `switches` is the
   map parseSwitches gives; a switch that differs from the stick goes to
   plan.switches as [name, wanted], and only when the image reports its state. */
function classify(backup, switches) {
  const rows = new Map(S.SCHEMA.map((r) => [r.name, r]));
  const plan = { same: [], change: [], identity: [], refused: [], unknown: [], invalid: [], switches: [], notes: [] };
  /* A backup is judged as a whole: the address and its mask, the second
     address and whether it is on are each read from the file first, as the
     daemon reads them from the same request. */
  const ctx = { get: (k) => (backup.has(k) ? backup.get(k) : S.VALUES[k]) };

  /* With the rules of the OLT the TPID is a setting of its own: a line whose OLT sends
     the rules for two tags needs it, and the outer VLAN is not read. */
  const olt = vlanChoice(Object.fromEntries(['VLAN_CFG_TYPE', 'VLAN_MANU_MODE'].map((k) => [k, ctx.get(k)]))) === 'olt';
  const noOuter = !!backup.get('VLAN_MANU_OUTER_VID') && S.FW && S.FW.outer_vid === false;

  /* The own line settings (ODI_OWN_LINE). Off on the stick, the five values of
     the file go to the shared store unless the file turns it on. Turned off by
     the file, the shared values come back, which the stick does not show: the
     five of the file are all written then, those equal to the own ones too. */
  const want = backup.get(OWN_LINE);
  const old = want === '1' && S.FW && S.FW.own_line === false;
  const goesOff = want !== undefined && ownGoesOff([[OWN_LINE, want]]);

  if (old) plan.notes.push('This firmware cannot keep its own copy: the VLAN tag settings and the OMCC version of the file '
    + 'reach the stock firmware too.');
  else if (want === '1' && !ownOn()) plan.notes.push('The file keeps the VLAN tag settings and the OMCC version for this firmware '
    + 'only. The stock firmware keeps the ones the stick has now: the file does not hold them.');
  else if (goesOff) {
    plan.notes.push('The file turns "Keep separate from the stock firmware" off. ' + OWN_OFF_RISK
      + (OWN_KEYS.some((k) => backup.has(k)) ? ' The values of the file for these settings are then written to the shared '
        + 'ones, so the stock firmware gets them too.' : ''));
  }
  else if (want === undefined && ownOn() && OWN_KEYS.some((k) => backup.has(k))) {
    plan.notes.push('This stick keeps the VLAN tag settings and the OMCC version for this firmware only: the values of the file '
      + 'go there, and the stock firmware keeps its own.');
  }

  for (const [name, value] of backup) {
    const row = rows.get(name);

    if (!row) { plan.unknown.push(name); continue; }
    if (row.writable === 'never') {
      /* Only report it as refused if it would actually have changed
         something -- a backup always contains these, and listing nine
         untouched keys as problems every time trains people to ignore the
         list. */
      if (S.VALUES[name] !== value) plan.refused.push(name);
      continue;
    }
    /* Two tags need both keys: with the TPID alone a line loses its downstream. */
    if (noOuter && (name === 'VLAN_MANU_OUTER_VID' || (name === 'SVLAN_TPID_8100' && !olt))) {
      plan.invalid.push([name, value, 'this firmware cannot add an outer VLAN']);
      continue;
    }
    if (old && name === OWN_LINE) {
      plan.invalid.push([name, value, 'this firmware cannot keep its own copy']);
      continue;
    }
    /* Off and never set are the same. */
    if ((S.VALUES[name] === value || (name === OWN_LINE && !ownOn() && value !== '1'))
        && !(goesOff && OWN_KEYS.includes(name))) { plan.same.push(name); continue; }
    /* What the daemon will refuse, said now and not after the write. */
    const why = valueProblem(row, value, ctx);
    if (why) { plan.invalid.push([name, value, why]); continue; }
    (row.writable === 'identity' ? plan.identity : plan.change).push([name, value]);
  }
  /* A backup leaves out the keys that were unset when it was made. One that holds
     the VLAN choice had no outer VLAN then, so what the stick has of it goes.
     The TPID stays when the OLT sets the rules before and after: a file from a
     firmware without that key leaves it out too, and the line may need it.
     The TPID goes first: a write that fails between the two then leaves one
     tag, not a line with no downstream. */
  if (backup.has('VLAN_CFG_TYPE') && backup.has('VLAN_MANU_MODE')) {
    for (const [name, off] of [['SVLAN_TPID_8100', '0'], ['VLAN_MANU_OUTER_VID', '']]) {
      const row = rows.get(name);
      const now = S.VALUES[name];

      if (row && row.writable !== 'never' && !backup.has(name) && now && Number(now)) {
        if (name === 'SVLAN_TPID_8100' && olt && vlanChoice(S.VALUES) === 'olt')
          plan.notes.push('SVLAN_TPID_8100 is on and not in the file, so it stays on. Only a line whose OLT sends rules with two tags needs it: '
            + 'on any other, turn it off in Config, VLAN.');
        else plan.change.push([name, off]);
      }
    }
  }
  /* The stick says which switches it has: an image that does not report one
     cannot be asked to set it, so it is left out rather than guessed. */
  const have = (S.FW && S.FW.switches) || {};

  for (const [name, want] of switches || []) {
    if (typeof have[name] === 'boolean' && have[name] !== want) plan.switches.push([name, want]);
  }
  return plan;
}

const line = (cls, text) => el('div', cls, text);

/* Let the page paint a "working" line before the key derivation holds the thread. */
const paint = () => new Promise((r) => setTimeout(r, 30));

/*
 * Fetch the backup and hand it to the browser, encrypted when a password is
 * given (see crypto.js for the format and how to open it elsewhere). The key
 * derivation runs here, in the page: the stick never sees the password.
 */
async function fetchBackup() {
  const r = await send('/api/backup', { cache: 'no-store' });

  /* A refusal says why in its body (the factory password, a failed dump). */
  if (!r.ok) throw new Error((await r.text()).trim() || 'backup failed: HTTP ' + r.status);
  const bytes = new Uint8Array(await r.arrayBuffer());

  if (!bytes.length) throw new Error('the backup came back empty');
  const files = parseFiles(new TextDecoder().decode(bytes));

  /* A download that stopped early looks like a backup until it is needed. */
  if (files.error) throw new Error('the backup came back incomplete; try again');
  return { bytes, files };
}

/* `tag` goes into the file name, for the copy a restore saves first. */
async function saveBackup(password, tag = '') {
  const got = await fetchBackup();
  let { bytes } = got;

  if (password) {
    await paint();
    bytes = encryptBackup(bytes, password);
  }
  /* Name it for the stick and the day, so a folder of these is still
     readable in six months. */
  const stamp = new Date().toISOString().slice(0, 10);
  const a = document.createElement('a');

  a.href = URL.createObjectURL(new Blob([bytes], { type: 'application/octet-stream' }));
  a.download = `odi-config-${location.hostname}-${stamp}${tag}.xml${password ? '.enc' : ''}`;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 30000);
  return { size: bytes.length, encrypted: !!password, skipped: [...got.files.skipped.keys()] };
}

/*
 * The text of a backup file, or null with the reason shown: a decrypted file
 * is used only if it parses as a backup. CBC cannot tell a wrong password
 * from damage, and one wrong password in 256 passes the padding check.
 */
function backupText(bytes, password, out) {
  const plain = isEncrypted(bytes) ? decryptBackup(bytes, password) : bytes;
  const text = plain ? new TextDecoder().decode(plain) : '';

  const damaged = parseFiles(text).error;

  if (parseBackup(text).size && !damaged) return text;
  if (damaged && text) {
    out.append(line('bad', damaged));
    return null;
  }
  out.append(line('bad', isEncrypted(bytes)
    ? 'Wrong password, or the file is damaged. Nothing was read.'
    : 'No settings found in that file. A backup looks like <Value Name="..." Value="..."/> — it is what the '
      + 'Download button above produces.'));
  return null;
}

/*
 * The tick boxes of the identity rows, by name, rebuilt with every plan. The
 * selection lives in these elements and is read from them when the button is
 * pressed: nothing is ticked by default, as before, and a new file or a new
 * password starts again from none.
 */
let PICK = new Map();

/* The identity rows (keys and switches) of `list`, [name, value] pairs, that are ticked. */
function ticked(list) {
  return list.filter(([name]) => PICK.has(name) && PICK.get(name).checked);
}

/*
 * What the confirmation says about exactly these identity items. The serial
 * warning is always there; MAC_KEY and ELAN_MAC_ADDR get their own line
 * because they are unique per stick and, unlike the serial, are not something
 * an OLT can be told to forget; the switch changes what the OLT is told.
 */
function identityQuestion(keys, switches) {
  const names = [...keys, ...switches];
  let t = 'Write ' + count(names.length, 'identity item') + ' (' + names.join(', ') + ')?';

  /* The serial warning is for the keys the line authenticates on; the switch
     alone only changes what the OLT is told about versions and model. */
  if (keys.length)
    t += '\n\nOnly do this onto the stick the backup came from: on another stick the OLT would see '
      + 'two ONUs with the same serial number on the line.';

  if (keys.includes('MAC_KEY') || keys.includes('ELAN_MAC_ADDR'))
    t += '\n\n' + keys.filter((k) => k === 'MAC_KEY' || k === 'ELAN_MAC_ADDR').join(' and ')
      + ' is unique to each stick: copied onto another one, two sticks answer for the same hardware address.';
  if (switches.length)
    t += '\n\nThe identity switch decides whether the OLT is told the stored versions and model or the '
      + 'image defaults; it takes effect when OMCI is applied, which interrupts internet while the ONU registers again.';
  return t + '\n\nContinue?';
}

/* What the file has and a restore leaves out, and why. */
function renderSkipped(plan, host) {
  for (const [name, value, why] of plan.invalid)
    host.append(line('warn', `${name} = ${value === '' ? '(empty)' : value} is skipped: ${why}.`));
  for (const t of plan.notes) host.append(line('warn', t));
  if (plan.refused.length)
    host.append(line('warn', 'Not restorable, and skipped: ' + plan.refused.join(', ')
      + '. A wrong host port mode cuts every way into the stick, so a restore '
      + 'never writes it.' + (plan.refused.some((k) => k.startsWith('HOST_'))
      ? ' Config, Network, Host port tries one before it is stored.' : '')));
  if (plan.unknown.length)
    host.append(line('warn', plan.unknown.length === 1
      ? "1 key in the file is not in this image's schema and will be skipped."
      : plan.unknown.length + " keys in the file are not in this image's schema and will be skipped."));
}

function renderPlan(plan, host, withFiles) {
  host.textContent = '';
  PICK = new Map();
  const n = plan.change.length + plan.identity.length + plan.switches.length;

  if (!n) {
    /* With files in the backup, what is said here is about the settings only:
       the list below may still have something to write. */
    const left = 'every difference is one a restore leaves out.';

    host.append(plan.invalid.length || plan.refused.length
      ? (withFiles ? line('warn', 'No setting of this backup can be restored: ' + left)
        : line('bad', 'Nothing in this backup can be restored: ' + left))
      : line('good', withFiles ? 'The settings in this backup match what the stick already holds.'
        : 'This backup matches what the stick already holds. Nothing to restore.'));
    renderSkipped(plan, host);
    return false;
  }

  const idn = plan.identity.length + plan.switches.length;

  host.append(line(null, count(plan.change.length, 'setting differs', 'settings differ')
    + (idn ? `, plus ${count(idn, 'identity item')} you choose below` : '')
    + `. ${count(plan.same.length, 'already matches', 'already match')}.`));

  const list = el('table', 'data diff');
  const head = el('tr');
  for (const h of ['Setting', 'On the stick', 'In the backup'])
    head.append(el('th', null, h));
  list.append(head);

  /* One row. An identity row has its own tick box, unticked: the name is the
     box label, so a click on it and the keyboard both toggle it. */
  const row = (name, shown, was, value, identity) => {
    const tr = el('tr');
    const key = el('td', 'mono');

    if (identity) {
      const box = el('input');
      const lab = el('label', 'check');

      box.type = 'checkbox';
      box.checked = false;
      box.onchange = update;
      PICK.set(name, box);
      lab.append(box, el('span', null, shown), el('span', 'tag identity', 'Identity'));
      key.append(lab);
    } else key.append(shown);
    tr.append(key);
    tr.append(el('td', 'mono was', was));
    tr.append(el('td', 'mono now', value));
    list.append(tr);
  };
  const text = (v) => (v === undefined || v === '' ? '(empty)' : v);

  for (const [name, value] of plan.change) row(name, name, text(S.VALUES[name]), text(value), false);
  for (const [name, value] of plan.identity) row(name, name, text(S.VALUES[name]), text(value), true);
  for (const [name, want] of plan.switches)
    row(name, name + ' (switch)', want ? 'off' : 'on', want ? 'on' : 'off', true);
  const wrap = el('div', 'tablewrap');
  wrap.append(list);
  host.append(wrap);

  if (idn) {
    const all = el('button', 'quiet', 'Tick all identity rows');

    all.type = 'button';
    all.onclick = () => { for (const box of PICK.values()) if (!box.disabled) box.checked = true; update(); };
    host.append(el('p', 'help', 'Identity rows are what the OLT knows this stick by. Tick only the ones to '
      + 'copy: onto the stick the backup came from, all of them; onto another stick, only what that '
      + 'stick should answer for. Unticked rows are left as they are.'));
    host.append(all);
  }

  renderSkipped(plan, host);
  return true;
}

/*
 * The order the keys are written in. The daemon judges a server (DNS_SERVERS,
 * NTP_SERVER, SYSLOG_SERVER) against the addresses and routes of the same
 * request, else the stored ones, and a host name against the DNS servers the
 * same way; so a server is never sent before the keys it depends on are
 * stored, or in the same request. First the management addresses and the
 * static routes (judged together, in one request: they are at most six keys),
 * then the management VLAN pair (its address is judged against those, and the
 * two keys against each other), then DNS_SERVERS, then the two that may be
 * names, then everything else, each group in the order of the file. The first
 * four groups are eleven keys at most, so they all land in the first batch of
 * twelve.
 */
const SERVER_NAMES = ['DNS_SERVERS', 'NTP_SERVER', 'SYSLOG_SERVER'];
const ORDER = [
  /* Before the five values it decides the store of. */
  ['ODI_OWN_LINE'],
  ['LAN_IP_ADDR', 'LAN_SUBNET', 'LAN_ENABLE_IP2', 'LAN_IP_ADDR2', 'LAN_SUBNET2', 'LAN_ROUTES'],
  ['MGMT_VLAN', 'MGMT_VLAN_ADDR'],
  ['DNS_SERVERS'],
  ['NTP_SERVER', 'SYSLOG_SERVER'],
];
function orderPairs(pairs) {
  const rank = (k) => {
    const g = ORDER.findIndex((names) => names.includes(k));
    return g < 0 ? ORDER.length : g;
  };
  return pairs.map((p, i) => [p, i]).sort((a, b) => rank(a[0][0]) - rank(b[0][0]) || a[1] - b[1]).map(([p]) => p);
}

/*
 * Apply in batches. /api/config is per-key -- a refused or invalid key does not
 * stop the others and each gets its own verdict -- so the batch size is only
 * about not building a request larger than the daemon will read.
 */
async function apply(pairs, confirmed) {
  const results = [];

  pairs = orderPairs(pairs);
  /* Turning the own line settings on goes alone, and first: refused, the
     values after it would reach the store the stock firmware reads, so nothing
     else is written. */
  const alone = !!pairs.length && pairs[0][0] === OWN_LINE && pairs[0][1] === '1';
  for (let i = 0; i < pairs.length;) {
    const chunk = pairs.slice(i, i + (alone && !i ? 1 : 12));
    const body = new URLSearchParams(chunk);

    /* Only a request that carries a ticked identity key says it is confirmed;
       an identity key that was not ticked is never in `pairs` at all. */
    if (confirmed && chunk.some(([k]) => confirmed.has(k))) body.set('_confirm', 'identity');
    const r = await send('/api/config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
    });
    const j = await r.json();
    for (const res of j.results || []) results.push(res);
    i += chunk.length;
    if (alone && i === 1 && !(j.results || []).some((x) => x.ok)) {
      for (const [name] of pairs.slice(1))
        results.push({ name, ok: false, error: 'not written, as the setting before it was not' });
      break;
    }
  }
  return results;
}

/* `confirmed` is the Set of ticked identity key names, or nothing.
   Writes the pairs, then reads the stored values back and draws the page
   from them, as a save does, so the header, the title and the fields show
   what the stick now holds. A failed read-back leaves the page as it was and
   says so; the writes are done either way. */
async function applyAndRefresh(pairs, confirmed) {
  const results = await apply(pairs, confirmed);
  let fresh = true;
  try {
    await readValues();
    renderAll();
  } catch (e) { fresh = false; }
  return { results, fresh };
}

/* When each written key takes effect, as [class, text] lines: only what holds
   for these keys. A restore runs no action but the OMCI one it offers, so a
   key with another waits for the boot, which reads them all. */
function whenText(names, before, after) {
  if (!names.length) return [];
  if (!imageAware()) return [['warn', 'Written, not applied. A reboot applies all of it.']];
  const by = { now: [], omci: [], off: [], boot: [], stock: [] };
  for (const k of names) {
    const cost = omciCost([k], before, after);
    const set = settingOf(k);
    /* Turned on, it copies what is in force. */
    by[cost === 'unreported' ? 'off' : cost ? 'omci' : !set ? 'stock' : set.action === 'none' || k === OWN_LINE ? 'now' : 'boot'].push(k);
  }
  const out = [];
  if (by.now.length) out.push([null, 'Nothing to apply, read each time they are used: ' + by.now.join(', ') + '.']);
  if (by.omci.length) out.push(['warn', 'Written, and in effect once OMCI is applied: ' + by.omci.join(', ') + '.']);
  if (by.off.length && by.omci.length) out.push([null, 'Not reported to the OLT while the identity switch is off: ' + by.off.join(', ') + '.']);
  if (by.boot.length) out.push(['warn', 'Written, and in effect at the next reboot: ' + by.boot.join(', ') + '.']);
  if (by.stock.length) out.push([null, `${by.stock.length} of the written settings change nothing on this firmware.`]);
  return out;
}

let PLAN = null;
let BYTES = null;
/* The files part of the plan and its tick boxes, and which review they are of:
   another file chosen while the stick is still answering drops the answer. */
let FILES = null;
let BOXES = new Map();
let REVIEW = 0;
/* The password the chosen file was opened with, empty for a plain one. Kept
   from then: a field edited later would encrypt the copy of the stick with a
   password nobody tried. */
let PASS = '';
/* A write is under way. */
let BUSY = false;

/* The file rows that are ticked and still to write. */
function chosenFiles() {
  return FILES ? FILES.rows.filter((r) => BOXES.has(r.name) && BOXES.get(r.name).checked
    && !BOXES.get(r.name).disabled) : [];
}

const count = (n, one, many = one + 's') => `${n} ${n === 1 ? one : many}`;

/* The button says what a press writes, and is off when that is nothing. */
function update() {
  const go = $('#restore-go');
  const parts = [];

  if (PLAN) {
    const identity = ticked(PLAN.identity).length + ticked(PLAN.switches).length;
    const files = chosenFiles().length;

    if (PLAN.change.length) parts.push(count(PLAN.change.length, 'setting'));
    if (identity) parts.push(count(identity, 'identity item'));
    if (files) parts.push(count(files, 'file'));
  }
  const last = parts.pop();

  go.textContent = last ? 'Write ' + (parts.length ? parts.join(', ') + ' and ' : '') + last
    : PLAN ? 'Nothing to write' : 'Write to the stick';
  go.disabled = BUSY || !last;
}

/* The Backup block: both fields must agree, and an empty one is not a password. */
function wireBackup() {
  const out = $('#backup-out');
  const go = $('#backup-go');

  go.onclick = async () => {
    const pw = $('#backup-pass').value;

    out.textContent = '';
    if (!pw) { out.append(line('bad', 'Enter a password, or use Download without encryption.')); return; }
    if (pw !== $('#backup-pass2').value) { out.append(line('bad', 'The two passwords differ.')); return; }
    go.disabled = true;
    out.append(line(null, 'Encrypting…'));
    try {
      const done = await saveBackup(pw);

      out.textContent = '';
      out.append(line('good', `Encrypted backup saved (${done.size} bytes). Keep the password: it cannot be recovered.`));
      if (done.skipped.length)
        out.append(line('warn', 'Not in it: ' + done.skipped.map(nameOf).join(', ') + '. Copy over SSH what you need.'));
    } catch (e) {
      out.textContent = '';
      out.append(line('bad', String(e.message || e)));
    }
    go.disabled = false;
  };

  /* A button, not a link, so it looks and reads as the one beside it. The
     click does what the old link did: a download link to confd, which names
     the file (Content-Disposition) and leaves the page where it is. */
  $('#backup-plain').onclick = () => {
    const a = document.createElement('a');

    a.href = '/api/backup';
    a.download = '';
    document.body.append(a);
    a.click();
    a.remove();
  };
}

/* A little longer than confd lets the download run (FLASH_BACKUP_MAX_S, 15 minutes). */
const FLASH_WAIT_MS = 16 * 60 * 1000;

const FLASH_CUT = 'The download stopped before the end, so nothing was saved. Try again.';

/*
 * Fetch the whole flash and hand it to the browser only when all of it is
 * here. A plain download link would save the error text of a refusal under
 * the name of the backup, or leave a cut file to be taken for a whole one.
 */
async function saveFlash(progress) {
  const r = await send('/api/flash-backup', { cache: 'no-store' }, FLASH_WAIT_MS);

  if (!r.ok) throw new Error((await r.text()).trim() || 'download failed: HTTP ' + r.status);
  const want = Number(r.headers.get('Content-Length'));
  const parts = [];
  let got = 0;

  try {
    const reader = r.body.getReader();

    for (;;) {
      const { done, value } = await reader.read();

      if (done) break;
      parts.push(value);
      got += value.length;
      progress(got, want);
    }
  } catch (e) {
    throw new Error(FLASH_CUT);
  }
  if (!want || got !== want) throw new Error(FLASH_CUT);
  const stamp = new Date().toISOString().slice(0, 10);
  const a = document.createElement('a');

  a.href = URL.createObjectURL(new Blob(parts, { type: 'application/octet-stream' }));
  a.download = `odi-flash-${location.hostname}-${stamp}.bin`;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 30000);
  return got;
}
copyDeps.saveFlash = saveFlash;

function wireFlash() {
  const out = $('#flash-out');
  const go = $('#flash-go');

  go.onclick = async () => {
    const said = line(null, 'Reading the flash…');
    const mb = (n) => (n / 1048576).toFixed(1);

    out.textContent = '';
    out.append(said);
    go.disabled = true;
    go.dataset.busy = '1';
    try {
      const size = await saveFlash((got, want) => {
        said.textContent = `Reading the flash… ${mb(got)} of ${mb(want)} MB`;
      });

      out.textContent = '';
      out.append(line('good', `Saved, ${size} bytes. Keep it private.`));
    } catch (e) {
      out.textContent = '';
      out.append(line('bad', String(e.message || e)));
    }
    delete go.dataset.busy;
    go.disabled = false;
  };
}

function wireRestore() {
  wireBackup();
  wireFlash();
  const file = $('#restore-file');
  const out = $('#restore-out');
  const go = $('#restore-go');
  const passRow = $('#restore-pass-row');
  const decrypt = $('#restore-decrypt');

  /* Nothing is chosen yet; a write that was under way is another page load. */
  BUSY = false;

  /* A browser says nothing when the file chosen again is the one it holds. */
  file.onclick = () => { file.value = ''; };
  const forget = () => { PLAN = null; FILES = null; BOXES = new Map(); REVIEW++; update(); };
  forget();

  file.onchange = async () => {
    forget();
    BYTES = null;
    passRow.hidden = true;
    $('#restore-pass').value = '';
    out.textContent = '';
    const f = file.files && file.files[0];

    if (!f) return;
    const big = restoreSizeProblem(f.size);
    if (big) { out.append(line('bad', big)); return; }
    BYTES = new Uint8Array(await f.arrayBuffer());
    if (isEncrypted(BYTES)) {
      passRow.hidden = false;
      out.append(line(null, 'This backup is encrypted. Enter its password and press Decrypt.'));
      $('#restore-pass').focus();
      return;
    }
    await review();
  };

  /* Compare the files of the backup with those of a backup taken now. */
  const reviewFiles = async (saved, backup) => {
    const mine = REVIEW;
    const host = el('div');

    out.append(host);
    host.append(line(null, 'Reading the files on the stick…'));
    let current;

    try {
      current = (await fetchBackup()).files;
    } catch (e) {
      if (mine !== REVIEW) return;
      host.textContent = '';
      host.append(line('warn', 'The files in this backup cannot be compared or restored now: ' + String(e.message || e)));
      return;
    }
    if (mine !== REVIEW) return;
    FILES = planFiles(saved, current, whichStick(backup, S.VALUES));
    BOXES = renderFiles(FILES, host);
    for (const box of BOXES.values()) box.onchange = update;
    update();
  };

  /* Decrypt if need be, then the same parse, diff and review for both kinds. */
  const review = async () => {
    out.textContent = '';
    const text = backupText(BYTES, $('#restore-pass').value, out);

    if (text === null) return;
    PASS = isEncrypted(BYTES) ? $('#restore-pass').value : '';
    const backup = parseBackup(text);
    const saved = parseFiles(text);
    PLAN = classify(backup, parseSwitches(text));
    renderPlan(PLAN, out, saved.present);
    update();
    /* What the file and the stick agree on was stored, not necessarily
       applied: an apply that failed, or a page that was closed first. The
       page cannot tell; omcid can, and what=omci-live only acts on what waits:
       it asks for the full apply when that re-registers the ONU. Not where
       writing the file ends in an Apply now of its own, which does the same. */
    const omci = (name) => (settingOf(name) || {}).action === 'omci' || /^OMCI_CUSTOM_(ME|MCAST)$/.test(name);
    const next = omciCost(PLAN.change.map(([k]) => k), S.VALUES, { ...S.VALUES, ...Object.fromEntries(PLAN.change) });
    if (imageAware() && PLAN.same.some(omci) && next !== 'live' && next !== 'internet') {
      const note = el('div');
      note.append(line('help', 'If an OMCI key of this backup was stored before and never applied, apply it here. '
        + 'Nothing happens when none waits, and a change that re-registers the ONU asks first.'),
      line('warn', waitingVlanRisk(S.VALUES)));
      offer(out, 'omci', 'live', 'Apply what is stored', () => applyOmci(out, false, true), note);
    }
    if (saved.present) await reviewFiles(saved, backup);
  };

  decrypt.onclick = async () => {
    if (!BYTES) return;
    forget();
    out.textContent = '';
    out.append(line(null, 'Decrypting…'));
    await paint();
    await review();
  };

  go.onclick = async () => {
    const plan = PLAN;
    if (!plan) return;
    const ids = ticked(plan.identity);
    const sws = ticked(plan.switches);
    const pairs = [...plan.change, ...ids];
    const boxes = BOXES;
    let files = chosenFiles();

    if (!pairs.length && !sws.length && !files.length) return;
    /* Identity items are what the OLT authenticates this ONU by: written onto
       another stick they put two ONUs on the line with one serial. The tick
       boxes are the first guard, and this asks once more with the ticked
       ones named. */
    if ((ids.length || sws.length)
        && !(await ask(identityQuestion(ids.map(([k]) => k), sws.map(([k]) => k)),
          { action: 'Write identity items', danger: true }))) return;
    const calib = files.filter((r) => r.kind === 'calibration');
    const marks = files.filter((r) => ['hostkey', 'keys', 'identity'].includes(r.kind));
    if (marks.length && FILES.which !== 'same'
        && !(await ask(foreignQuestion(marks), { action: 'Write them', danger: true }))) return;
    /* A no leaves out the calibration, and nothing else. */
    if (calib.length && !(await ask(calibrationQuestion(calib, FILES.which),
      { action: 'Write calibration', back: 'Skip calibration', danger: true }))) {
      for (const r of calib) boxes.get(r.name).checked = false;
      files = files.filter((r) => !calib.includes(r));
      out.append(line('warn', 'The calibration is left out.'));
      update();
      if (!pairs.length && !sws.length && !files.length) return;
    }
    /* Another file may have been chosen while a dialog was open. */
    if (PLAN !== plan) return;
    BUSY = true;
    update();
    try {
      await write(plan, { ids, sws, pairs, files, boxes });
    } finally {
      BUSY = false;
      update();
    }
  };

  const write = async (plan, { ids, sws, pairs, files, boxes }) => {
    /* What is about to be overwritten, saved by the browser first, under the
       password of the file being restored when it has one. */
    try {
      const copy = await saveBackup(PASS, '-before-restore');
      const lost = files.map((r) => r.name).filter((n) => copy.skipped.includes(n));

      out.append(line(PASS ? null : 'warn', 'What the stick held was saved to your downloads first, '
        + (PASS ? 'with the password of this backup. ' : 'not encrypted: it holds passwords and keys. ')
        + 'To undo, restore that file and tick what to put back; what the stick did not have stays.'));
      if (lost.length && !(await ask('That copy does not hold ' + lost.join(', ') + ', which is on the stick and would '
          + 'be overwritten. Write anyway?', { action: 'Write without a copy', danger: true }))) return;
    } catch (e) {
      if (!(await ask('No copy of what the stick holds now could be saved (' + String(e.message || e)
          + '). Write anyway? This restore could not be undone.', { action: 'Write without a copy', danger: true }))) {
        return;
      }
    }
    const before = { ...S.VALUES };
    if (pairs.length + sws.length) out.append(line(null, `Writing ${count(pairs.length + sws.length, 'setting')}…`));

    /* The management addresses go through the trial, not the store: the
       stick keeps the old ones beside the new, and stores them only when the
       new ones answer. */
    const net = netaddrActive() ? pairs.filter(([k]) => isNetKey(k)) : [];
    let wrote = { results: [], fresh: true };
    try {
      if (pairs.length + sws.length)
        wrote = await applyAndRefresh(net.length ? pairs.filter(([k]) => !isNetKey(k)) : pairs, new Set(ids.map(([k]) => k)));
    } catch (e) {
      out.append(line('bad', String(e.message || e)), line('warn', 'The restore broke off, and some settings may be written '
        + 'already. Reload the page and choose the file again: it shows what still differs.'));
      return;
    }
    const { results, fresh } = wrote;
    const bad = results.filter((r) => !r.ok);
    const written = pairs.filter(([k]) => results.some((r) => r.ok && r.name === k));
    if (!fresh) out.append(line('warn', UNREAD));

    /* Only the switch ticked: no key was sent, so no count to report. */
    if (pairs.length)
      out.append(line(bad.length ? 'warn' : 'good',
        `${results.length - bad.length} written, ${bad.length} refused.`));
    for (const r of bad) out.append(line('bad', `${r.name}: ${r.error}`));

    const set = [];
    for (const [name, want] of sws) {
      try {
        const r = await send('/api/switch', {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ name, on: want ? '1' : '0' }).toString(),
        });
        const j = await r.json();

        if (!j.ok) throw new Error(j.error || 'refused');
        set.push(name);
        S.FW.switches = { ...(S.FW.switches || {}), [name]: j.on };
        renderIdentitySwitch();
        renderAll();
        out.append(line('warn', `${name} is now ${j.on ? 'on' : 'off'}. It takes effect when OMCI is applied.`));
      } catch (e) {
        out.append(line('bad', `${name}: ${String(e.message || e)}`));
      }
    }

    for (const row of files) {
      let why;
      try { why = await writeFile(row); } catch (e) { why = String(e.message || e); }
      if (why) out.append(line('bad', `${row.label}: ${why}`));
      else {
        boxes.get(row.name).disabled = true;
        out.append(line('good', `${row.label}: written; ${row.when}`));
      }
    }

    /* What is still to write, for a second press: the rows not ticked and what
       the stick refused. The addresses are being tried, not refused. */
    const isWritten = ([k]) => written.some(([w]) => w === k);
    const next = {
      ...plan,
      change: plan.change.filter((p) => !isWritten(p) && !net.includes(p)),
      identity: plan.identity.filter((p) => !isWritten(p)),
      switches: plan.switches.filter(([k]) => !set.includes(k)),
    };
    /* Unless another file was chosen meanwhile. */
    if (PLAN === plan) {
      PLAN = next;
      for (const k of [...written.map(([w]) => w), ...set]) if (PICK.has(k)) PICK.get(k).disabled = true;
      update();
    }
    const left = [...plan.identity.filter(([k]) => !ids.some(([i]) => i === k)).map(([k]) => k),
      ...plan.switches.filter(([k]) => !sws.some(([i]) => i === k)).map(([k]) => k)];

    if (left.length)
      out.append(line('warn', count(left.length, 'identity item was', 'identity items were') + ' left alone: '
        + left.join(', ') + '. To include ' + (left.length === 1 ? 'it' : 'them') + ', tick in the table and write again: '
        + 'only do that when restoring onto the stick the backup came from.'));

    /* With the trial the routes and addresses are not stored yet, and the
       daemon judges a server against the stored ones: a server that needs a
       restored route or address is refused until they are kept. */
    if (net.length && bad.some((r) => SERVER_NAMES.includes(r.name)))
      out.append(line('warn', 'A server above was refused because it needs an address or route that is only '
        + 'being tried. Keep them, then restore again or set the server on the Config tab.'));
    if (net.length) {
      out.append(line(null, 'The management address keys are tried, not written: the stick moves '
        + 'to them and goes back by itself unless you keep them on the new address.'));
      await startTrial(net, out);
    }

    /* Applying OMCI takes the outer VLAN off at once, the TPID only a restart. */
    if (pairs.some(([k, v]) => k === 'SVLAN_TPID_8100' && v !== '1') && results.some((r) => r.ok && r.name === 'SVLAN_TPID_8100'))
      out.append(line('warn', 'SVLAN_TPID_8100 goes off: restart the stick for it, also after Apply now. Until then, if it has started '
        + 'with it, it drops what comes down with one VLAN tag.'));
    /* As after a save (followUp in save.js): keys rebuilt in place go as
       live, so nothing drops and an identity change saved earlier is not taken
       along unsaid. The switch re-registers the ONU. */
    const after = { ...before, ...Object.fromEntries(written) };
    for (const [cls, text] of whenText(written.map(([k]) => k), before, after)) out.append(line(cls, text));
    const cost = set.length ? 'internet' : omciCost(written.map(([k]) => k), before, after);
    if (!imageAware() || !cost) return;
    if (cost === 'unreported') {
      out.append(line(null, 'The restored OMCI keys are not reported to the OLT while the identity switch is '
        + 'off (Config, ONU identity), so restoring them changes nothing on the line.'));
      return;
    }
    /* A save asks this before it writes, because it applies at once. */
    const risk = vlanRisk(before, after, leavesOltRules(before, after) ? await installedRules() : null);
    if (risk) out.append(line('warn', 'Once OMCI is applied: ' + risk));
    /* It replaces Apply what is stored: it takes along what waited before, too. */
    if (cost === 'internet') offer(out, 'omci', 'internet', 'Apply now', () => applyOmci(out, true));
    else offer(out, 'omci', 'live', 'Apply now', () => applyOmci(out, false, true), risk ? null : line('warn', waitingVlanRisk(after)));
  };
}

export { parseBackup, parseSwitches, classify, renderPlan, ticked, identityQuestion, wireRestore, saveBackup, saveFlash, backupText, applyAndRefresh, orderPairs };
