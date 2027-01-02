/*
 * The files a backup carries beside the settings: reading them out of it,
 * saying what each one is, and writing back the ticked ones.
 *
 * confd defines the format (src/cfgfiles.c, docs/API.md): one comment per file
 * with its size and SHA-256, base64 inside, and an end line with the count.
 * The names this page writes are the ones confd writes; everything else in a
 * backup is listed and left alone.
 */

import { el, send } from './dom.js';
import { sha256 } from './crypto.js';

const CUT = 'The backup is damaged or cut short. Nothing was read from it.';

const hex = (bytes) => [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');

function unbase64(text) {
  const raw = atob(text.replace(/\n/g, ''));
  const out = new Uint8Array(raw.length);

  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

/*
 * { present, error, files: Map name -> {bytes, sha256}, skipped: Map name -> reason }.
 * `present` is false for a backup made before files were carried. A backup that
 * says it has them is taken whole or not at all.
 */
function parseFiles(input) {
  const text = input.replace(/\r\n/g, '\n');
  const out = { present: false, error: '', files: new Map(), skipped: new Map() };
  const head = /<!-- odi-files format=(\d+) -->/.exec(text);

  if (!head) return out;
  out.present = true;
  if (head[1] !== '1') {
    out.error = 'This backup was made by a newer version of this page. Update the firmware to restore it.';
    return out;
  }
  const re = /<!-- odi-file name=(\S+) mode=[0-7]{3} size=(\d+) sha256=([0-9a-f]{64})\n([A-Za-z0-9+/=\n]*)-->/g;
  let m;
  let n = 0;

  while ((m = re.exec(text))) {
    let bytes;

    try { bytes = unbase64(m[4]); } catch (e) { bytes = null; }
    if (!bytes || bytes.length !== Number(m[2]) || hex(sha256(bytes)) !== m[3] || out.files.has(m[1])) {
      out.error = CUT;
      return out;
    }
    out.files.set(m[1], { bytes, sha256: m[3] });
    n++;
  }
  const end = /<!-- odi-end files=(\d+) -->/.exec(text);

  if (!end || Number(end[1]) !== n || (text.match(/<!-- odi-file name=/g) || []).length !== n) out.error = CUT;
  /* The stores follow the end line, so a file cut inside them is seen by
     their own tags: two of them, each closed, the last at the end. */
  const opens = (text.match(/^\s*<Config[ >]/gm) || []).length;

  if (opens && (opens < 2 || opens !== (text.match(/^\s*<\/Config>/gm) || []).length || !text.trimEnd().endsWith('</Config>')))
    out.error = CUT;
  const skip = /<!-- odi-file-skipped name=(\S+) reason=([a-z]+) -->/g;

  while ((m = skip.exec(text))) out.skipped.set(m[1], m[2]);
  return out;
}

const SKIPPED = {
  size: 'too large for a backup',
  count: 'there are too many files',
  unreadable: 'the stick could not read it',
  name: 'its name has characters a backup cannot carry',
};

/* confd writes ? for a name a backup cannot carry. */
const nameOf = (name) => (name.endsWith('?') ? 'A file with an unusual name' : name);

/*
 * What confd restores. `tick`: ticked when the file is missing on the stick the
 * backup came from. Nothing is ticked otherwise.
 */
const calibration = (what) => ({
  kind: 'calibration', tick: true, label: 'Laser calibration (' + what + ')',
  note: 'Laser settings of one unit, which may be impossible to make again. The stock firmware reads them; this one does not.',
  when: 'the stock firmware reads it when it next starts.',
});
const KNOWN = {
  'rtl-3320-backup.bin': calibration('rtl-3320-backup.bin'),
  'bosa_calibrate.bin': calibration('bosa_calibrate.bin'),
  'europa.data': calibration('europa.data'),
  'rtl8290b.data': calibration('rtl8290b.data'),
  'dropbear.d/ed25519': {
    kind: 'hostkey', tick: true, label: 'SSH host key',
    note: 'How your SSH program recognises this stick. Put it back and SSH stops warning that the key changed.',
    when: 'SSH uses it after the next reboot.',
  },
  'dropbear.d/authorized_keys': {
    kind: 'keys', tick: false, label: 'SSH keys that may sign in',
    note: 'Whoever holds one of these keys can sign in as root. It replaces the list on the stick.',
    when: 'it counts from the next SSH sign-in.',
  },
  'identity.orig': {
    kind: 'identity', tick: true, label: 'First captured identity',
    note: 'The identity the stick had when it first started this firmware. Config, ONU identity can go back to it.',
    when: 'nothing changes until you use it under Config, ONU identity.',
  },
  'confd.hosts': {
    kind: 'plain', tick: true, label: 'Extra host names of this page',
    note: 'The names this page answers to besides its address. It replaces the list on the stick.',
    when: 'it counts at once.',
  },
  'confd.setup': {
    kind: 'plain', tick: true, label: 'Setup assistant done',
    note: 'Stops the setup assistant from opening again.',
    when: 'the next time the page is loaded.',
  },
  'update-check.off': {
    kind: 'plain', tick: true, label: 'Update check off',
    note: 'Stops the page from looking for new releases.',
    when: 'the next time the page is loaded.',
  },
  'login-pon-state.on': {
    kind: 'plain', tick: false, label: 'Line state on the sign-in page',
    note: 'Shows the fibre line state to anyone who opens the sign-in page.',
    when: 'it counts at once.',
  },
};

/* The stock firmware reads these and copies its own over them at each start,
   unless the file itself sets DEBUG_MODE (its runomci.sh). */
const OMCI_FILE = 'An OMCI file of the stock firmware, which this one does not read. The stock one replaces it at each '
  + 'start unless you set DEBUG_MODE in it: if you did, copy it back over SSH.';

/* Files a backup holds that this page does not write, and why. */
const KEPT = {
  'confd.auth': 'The password of this page. Set it under System, Access instead: an old one could lock you out.',
  'odi.conf': 'Settings of this firmware: restored with the other settings.',
  'omci_mib.cfg': OMCI_FILE,
  'omci_custom_opt.conf': OMCI_FILE,
  'lan-ip': 'An address that replaces the one in the settings. A wrong one would cut you off.',
};
const SWITCH_NOTE = 'A start-up switch. Some of them stop the line or this page, so set it over SSH.';
const SWITCHES = /(\.off|\.on)$|^(confirm-arp|pon-steps|gpon-hold)$/;

/* Whether the backup is of the stick in hand: same, other or unknown. */
function whichStick(backup, values) {
  const keys = ['GPON_SN', 'ELAN_MAC_ADDR'];

  if (keys.some((k) => !backup.get(k) || !values[k])) return 'unknown';
  return keys.every((k) => backup.get(k).toLowerCase() === values[k].toLowerCase()) ? 'same' : 'other';
}

/* What a file of names or keys would put on the stick, to judge it by before
   ticking. A key comment is whatever its owner typed, so the end of the key
   itself goes with it. */
function listing(name, bytes) {
  if (name !== 'dropbear.d/authorized_keys' && name !== 'confd.hosts') return '';
  const lines = new TextDecoder().decode(bytes).split(/[\r\n]+/).filter((l) => l.trim() && !l.startsWith('#'));
  const keys = name !== 'confd.hosts';
  const shown = lines.map((l) => {
    if (!keys) return l;
    const m = /(?:^|\s)(?:ssh|ecdsa|sk)-\S+\s+([A-Za-z0-9+/=]+)\s*(.*)$/.exec(l);

    return m ? (m[2] ? m[2] + ' ' : '') + '(…' + m[1].slice(-8) + ')' : l.slice(0, 40);
  });

  return (keys ? 'Keys in the backup: ' : 'Names in the backup: ') + shown.join(', ');
}

const sameBytes = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);

/*
 * `saved` and `current` are parseFiles results, of the chosen backup and of one
 * just taken from the stick. { which, rows, kept, skipped }.
 */
function planFiles(saved, current, which) {
  const plan = { which, rows: [], kept: [], skipped: [...saved.skipped] };

  for (const [name, f] of saved.files) {
    const known = Object.hasOwn(KNOWN, name) ? KNOWN[name] : null;

    if (!known) {
      /* No reason of its own: such names are listed together. */
      plan.kept.push([name, Object.hasOwn(KEPT, name) ? KEPT[name] : SWITCHES.test(name) ? SWITCH_NOTE : '']);
      continue;
    }
    const now = current.files.get(name);
    /* One the stick holds and could not put in the backup is not missing. */
    const state = now ? (sameBytes(now.bytes, f.bytes) ? 'same' : 'different')
      : current.skipped.has(name) ? 'different' : 'missing';

    plan.rows.push({ name, ...known, state, bytes: f.bytes, sha256: f.sha256,
      ticked: known.tick && state === 'missing' && which === 'same' });
  }
  return plan;
}

const STATE = { different: 'Different', missing: 'Not on the stick' };

const WHOSE = {
  other: 'The serial number or MAC address of this backup is not the one of this stick, so no file is ticked. Tick only '
    + 'if you know it is its own backup (a stick whose settings were erased gets a new MAC address).',
  unknown: 'The page cannot tell whether this backup is from this stick (a serial number or MAC address is missing), '
    + 'so no file is ticked. Tick only if you know it is its own backup.',
};

/* Draws the plan into `host` and returns the tick boxes, by file name. */
function renderFiles(plan, host) {
  const pick = new Map();

  host.textContent = '';
  if (!plan.rows.length && !plan.kept.length && !plan.skipped.length) return pick;
  host.append(el('h3', null, 'Files'));
  if (WHOSE[plan.which] && plan.rows.some((r) => r.state !== 'same')) host.append(el('p', 'callout warn', WHOSE[plan.which]));
  const list = el('ul', 'files');

  /* A file the stick already holds has nothing to choose: one line counts them. */
  const same = plan.rows.filter((r) => r.state === 'same').length;

  for (const r of plan.rows) {
    if (r.state === 'same') continue;
    const li = el('li');
    const lab = el('label', 'check');
    const box = el('input');

    box.type = 'checkbox';
    box.checked = r.ticked;
    pick.set(r.name, box);
    lab.append(box, el('span', null, r.label), el('span', 'tag changed', STATE[r.state]));
    li.append(lab, el('p', 'help', r.note));
    const what = listing(r.name, r.bytes);

    if (what) li.append(el('p', 'help', what));
    list.append(li);
  }
  host.append(list);
  if (same) {
    host.append(el('p', 'help', same === 1 ? '1 file is already on the stick as it is in the backup.'
      : same + ' files are already on the stick as they are in the backup.'));
  }
  if (plan.kept.length) {
    const more = el('details', 'more');

    more.append(el('summary', null, 'In the backup, not restored from this page (' + plan.kept.length + ')'));
    for (const [name, why] of plan.kept) {
      if (!why) continue;
      const p = el('p', 'help');

      p.append(el('code', null, name), ' ' + why);
      more.append(p);
    }
    const other = plan.kept.filter(([, why]) => !why).map(([name]) => name);

    if (other.length)
      more.append(el('p', 'help', 'Others, to copy over SSH if you need them: ' + other.join(', ') + '.'));
    host.append(more);
  }
  for (const [name, why] of plan.skipped)
    host.append(el('div', 'warn', `${nameOf(name)} is not in this backup: ${Object.hasOwn(SKIPPED, why) ? SKIPPED[why] : why}.`));
  return pick;
}

/* Writes one row of the plan. Resolves to why it was not written, or to
   nothing when it was. */
async function writeFile(row) {
  const q = new URLSearchParams({ name: row.name, sha256: row.sha256 });

  if (row.kind === 'calibration') q.set('confirm', 'calibration');
  const r = await send('/api/restore-file?' + q.toString(), {
    method: 'POST',
    headers: { 'Content-Type': 'application/octet-stream' },
    body: row.bytes,
  });
  let j = null;

  try { j = await r.json(); } catch (e) { /* not the route's own answer */ }
  if (r.ok && j && j.ok) return '';
  return (j && j.error) || 'HTTP ' + r.status;
}

/* The question before writing calibration: its own dialog, never part of
   another one. */
function calibrationQuestion(rows, which) {
  return 'Write the laser calibration (' + rows.map((r) => r.name).join(', ') + ')?\n\n'
    + (which === 'same' ? 'The backup has the serial number and MAC address of this stick. A stick that was given them '
        + 'from another one looks the same here.'
      : which === 'other' ? 'THE BACKUP IS FROM ANOTHER STICK. The calibration of another unit can make the laser '
        + 'send at the wrong power, damage it or disturb other subscribers on the fibre.'
        : 'The page cannot tell whether the backup is from this stick. The calibration of another unit can make the '
          + 'laser send at the wrong power, damage it or disturb other subscribers on the fibre.')
    + '\n\nWrite it only if this file was made on this very unit. Skipping it leaves the rest of the restore as it is.';
}

/* The question before writing keys or the identity of a stick that may be
   another one. */
function foreignQuestion(rows) {
  return 'Write ' + rows.map((r) => r.label).join(', ') + ' from a backup that may belong to another stick?'
    + (rows.some((r) => r.kind === 'keys') ? '\n\nWhoever holds the listed keys can then sign in to this stick as root.' : '')
    + (rows.some((r) => r.kind !== 'keys') ? '\n\nTwo sticks would share what tells them apart.' : '');
}

export { nameOf, parseFiles, whichStick, planFiles, renderFiles, writeFile, calibrationQuestion, foreignQuestion, KNOWN };
