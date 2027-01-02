/*
 * The save bar, the write, and applying it.
 *
 * Nothing is applied implicitly by the daemon: a write changes the store and
 * the response says what applying it takes. On an image with a settings
 * table that is one or more of three actions, and the page runs or offers
 * each one according to its class:
 *
 *   LIVE                  network, sfp, pause, mcast, mgmt-vlan, tz, dns, and omci for the VLAN keys: applied straight
 *                         after the save (omcid rebuilds in place on SIGHUP)
 *   SERVICE RESTART       syslog, ntp, igmp: the daemon restarts straight after the save
 *   INTERRUPTS INTERNET   omci: offered as "Apply now", behind a confirmation
 *                         (omcid re-registers the ONU)
 *   REBOOT                reboot: offered as "Reboot now", behind a confirmation
 *
 * Without the table (a stock-based image) it is the old choice between
 * restarting omci_app and a reboot.
 */

import { $, el, createHelpToggle, ask, send } from './dom.js';
import {
  S, EDITS, readValues, CLASS_LABEL, CLASS_RANK, costBadge, imageAware, settingOf,
  IDENTITY_SWITCH, identitySwitchOn, reportedNow, vlanRisk, waitingVlanRisk, leavesOltRules, dropIgnoredEdits,
  OWN_LINE, OWN_KEYS, OWN_OFF_RISK, ownGoesOff, ownCost, costOf,
} from './state.js';
import { invalidEdits, onMgmtVlan, VLAN_KEYS } from './validate.js';
import { renderAll, markPending, showConfig, viewOf, labelOf } from './config.js';
import { isNetKey, netaddrActive, servedOn, startTrial, originOf, followAddresses } from './netaddr.js';
import { trySaved } from './identitytrial.js';
import { followReboot } from './firmware.js';
import { installedRules } from './services.js';
import { waitingRisk } from './delivery.js';

/* config.js raises this whenever a field changes; it does not import this
   module, so the dependency runs one way only. */
document.addEventListener('edits-changed', () => refreshSaveBar());

/* The keys that are written together with another one: LOID_OLD follows
   LOID, because the OLD value wins whenever the two differ, and saving LOID
   alone would change nothing the OLT sees. */
function withPairs(pairs) {
  const out = [...pairs];
  const have = new Map(pairs);
  for (const [name, row] of Object.entries(S.SETTINGS)) {
    if (row.pair && have.has(row.pair) && !have.has(name)) out.push([name, have.get(row.pair)]);
  }
  return out;
}

/* Requests still running whose answer goes into #saveout: a save, or an
   Apply now or Reboot it offered. While one runs, Dismiss would hide the bar
   and the answer would land unseen, so it waits for them. */
let saveoutBusy = 0;

function dismissSaveout() {
  if (saveoutBusy > 0) return;
  $('#saveout').textContent = '';
  refreshSaveBar();
}
$('#saveout-dismiss').onclick = dismissSaveout;

/* A save asks the stick or writes: Save stays off, whatever is typed meanwhile,
   and so does Discard, which would not stop it. */
let SAVING = false;
function holdSave(on) { SAVING = $('#save').disabled = $('#discard').disabled = on; }

function saveoutIdle() { return saveoutBusy === 0; }

async function intoSaveout(run) {
  saveoutBusy++;
  refreshSaveBar();
  try { return await run(); } finally { saveoutBusy--; refreshSaveBar(); }
}

function refreshSaveBar() {
  const bar = $('#savebar');
  const n = EDITS.size;
  /* What a save answered stays until it is dismissed or the next save starts,
     and an Apply now or Reboot not used yet stays then too (clearAnswers): it
     is the rest of that save, and the edits it wrote are gone from the count. */
  const out = $('#saveout');
  const answered = out.children.length > 0 || out.textContent.trim() !== '';
  $('#savebar-in').hidden = n === 0;
  $('#saveout-wrap').hidden = !answered;
  $('#saveout-dismiss').disabled = saveoutBusy > 0;
  bar.hidden = n === 0 && !answered;
  $('#savecount').textContent = n === 1 ? '1 change' : n + ' changes';
  /* Disabled rather than failing on click: the field is already marked, and a
     Save button that does nothing is worse than one that says it cannot. */
  const bad = invalidEdits();
  $('#save').disabled = SAVING || bad.length > 0;
  $('#save').title = bad.length
    ? bad.map(([k, w]) => `${k}: ${w}`).join('\n') : '';
  const identity = [...EDITS.keys()].filter(
    (k) => (S.SCHEMA.find((r) => r.name === k) || {}).writable === 'identity');
  $('#confirmwrap').hidden = identity.length === 0;
  $('#confirmwhat').textContent = identity.join(', ');
  /* What saving these will cost, before the click rather than after it:
     one badge per class, most expensive first, each with how many of the
     pending changes carry it -- "1 interrupts internet, 2 live". */
  const byClass = {};
  for (const k of EDITS.keys()) {
    /* An identity key the switch keeps from the OLT costs nothing now. */
    const c = reportedNow(k) ? costOf(k, EDITS.get(k)) : null;
    if (c) byClass[c] = (byClass[c] || 0) + 1;
  }
  const host = $('#saveclasses');
  host.textContent = '';
  for (const c of Object.keys(byClass).sort((a, b) => CLASS_RANK[b] - CLASS_RANK[a])) {
    host.append(costBadge(c, byClass[c] + ' ' + (CLASS_LABEL[c] || c).toLowerCase()));
  }
  markPending();
}

function encode(pairs) {
  return pairs.map(([k, v]) =>
    encodeURIComponent(k) + '=' + encodeURIComponent(v)).join('&');
}

const form = (body) => ({
  method: 'POST',
  headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams(body).toString(),
});

/* A setting that was not saved: its label, as a link that opens the subtab it
   is on and focuses the field, and why. A key written with another one is
   edited there. A name with no control on the page stays as it is. */
function failedLine(name, why) {
  const key = (settingOf(name) || {}).pair || name;
  const row = S.SCHEMA.find((r) => r.name === key);
  const line = el('div', 'bad');
  if (!row || !viewOf(key)) {
    line.textContent = `${name}: ${why}`;
    return line;
  }
  const a = el('a', null, labelOf(row));
  a.href = '#config/' + key;
  /* The address already names it, so nothing would happen by itself. */
  a.onclick = () => { if (location.hash === '#config/' + key) showConfig(key); };
  line.append(a, ': ' + why);
  return line;
}

/*
 * POST /api/config with `pairs`, or null when the sign-in is gone. Turning the
 * own line settings on goes first, in a request of its own: the values sent
 * after it are kept for this firmware, and were it refused they would reach
 * the stock firmware, so nothing else is sent then.
 */
async function postConfig(pairs) {
  const post = async (list) => {
    const r = await send('/api/config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: encode(list),
    });
    if (r.status === 401) { location.href = '/login'; return null; }
    return r.json();
  };
  const on = pairs.find(([k, v]) => k === OWN_LINE && v === '1');
  const rest = pairs.filter((p) => p !== on);
  if (!on || !pairs.some(([k]) => OWN_KEYS.includes(k))) return post(pairs);
  const first = await post([on]);
  if (!first) return first;
  /* What was written stays reported, and the values left are named. */
  const done = first.results || [];
  const left = (why) => [...done, ...rest.filter(([k]) => k !== '_confirm')
    .map(([name]) => ({ name, ok: false, error: why }))];
  if (!done.some((x) => x.ok)) return { ...first, results: left('not written, as the setting before it was not') };
  try {
    const then = await post(rest);
    return then && { ...then, results: [...done, ...(then.results || [])] };
  } catch (e) {
    return { ...first, results: left(`it may not be written: ${e.message || e}`) };
  }
}

/* Every way out of a save, the early ones included, ends in refreshSaveBar():
   what it put into #saveout is only seen once the bar shows it. */
async function save() {
  if (SAVING) return;
  const out = $('#saveout');
  clearAnswers();
  await intoSaveout(async () => {
    try { await writeEdits(out); } finally { holdSave(false); }
  });
}

/* A save of edits other than those of Config, the Settings page of simple mode:
   the same checks and writes. `opts.confirmed` stands for the identity tick,
   `opts.before` runs after every question and before the write (false stops
   it), `opts.applyNow` runs an apply that drops the line instead of offering it,
   as the page said so before the Save. `opts.terse` says "Saved." once instead
   of a line per key. */
async function saveValues(out, edits, opts) {
  if (SAVING) return;
  clearAnswers(out);
  await intoSaveout(async () => {
    try { await writeEdits(out, edits, opts); } finally { holdSave(false); }
  });
}

async function writeEdits(out, edits = EDITS, opts = {}) {
  const edited = [...edits.entries()];
  if (!edited.length) return;
  let pairs = withPairs(edited);
  /* What was typed over a value while the save ran is still to be saved. */
  const typed = new Map(edited);
  const saved = (k) => { if (edits.get(k) === typed.get(k)) edits.delete(k); };

  if (opts.confirmed === undefined && !$('#confirmwrap').hidden && !$('#confirm').checked) {
    out.append(el('div', 'bad', 'Identity keys need the confirmation ticked.'));
    return;
  }

  /* The red marking on a field used to be the only consequence of an invalid
     value: save() never consulted it and POSTed anyway. The daemon rejects
     these too, but saying so here means the whole batch is not sent to find
     out. */
  const bad = invalidEdits(edits);
  if (bad.length) {
    for (const [name, why] of bad) {
      out.append(failedLine(name, why));
    }
    return;
  }
  /* Turning the own line settings off shows the shared values only after the
     write: a change to one of the five typed beside it was made against the
     own ones, and the rest would not be what the page showed. */
  const off = ownGoesOff(pairs);
  if (off && pairs.some(([k]) => OWN_KEYS.includes(k))) {
    out.append(el('div', 'bad', 'Not saved. Save "Keep separate from the stock firmware" on its own first: '
      + 'the VLAN tag settings and the OMCC version then show the shared values, and you can change those.'));
    return;
  }

  /* The ISP login is tried and not stored, where the image can do that. Held
     from here: it asks the stick, and typing would turn Save on again. */
  holdSave(true);
  pairs = await trySaved(pairs, out, saved);
  if (!pairs.length) return;
  if (opts.confirmed === undefined ? $('#confirm').checked : opts.confirmed) pairs.push(['_confirm', 'identity']);

  let live = false;
  /* The VLAN keys apply the moment they are saved, so this is the last
     point to say that a value can stop the traffic. So does a VLAN change
     saved earlier and not applied, with any key omcid takes live. */
  if (imageAware()) {
    const after = { ...S.VALUES, ...Object.fromEntries(pairs) };
    const leaves = leavesOltRules(S.VALUES, after);
    live = omciCost(pairs.map(([k]) => k), S.VALUES, after) === 'live';
    /* One save at a time while the stick is asked; save() turns it on again. */
    if (leaves || live || off) holdSave(true);
    const own = [off ? OWN_OFF_RISK : null, vlanRisk(S.VALUES, after, leaves ? await installedRules() : null)]
      .filter(Boolean).join(' ');
    /* Off, the shared values take the place of what waited. */
    const risk = [own, live && !off ? await waitingRisk(pairs, own) : null].filter(Boolean).join(' ');
    const cls = pairs.some(([k]) => k === 'SVLAN_TPID_8100') ? 'reboot' : off ? ownCost('0') : 'live';
    if (risk && !(await confirmClass(cls, risk + ' Continue?', 'Save'))) {
      out.append(el('div', 'warn', 'Not saved.'));
      return;
    }
  }

  /* Changing the management VLAN from a page opened over that VLAN cuts this
     very connection a second after the answer. Said before the save, not after. */
  if (pairs.some(([k]) => VLAN_KEYS.includes(k)) && onMgmtVlan(servedOn())) {
    const ok = await confirmClass('live', 'This page is open over the management VLAN, and this change moves or '
      + 'turns off that VLAN: the connection is lost a moment after saving. Reconnect through the untagged '
      + 'management address (or the new VLAN address). Continue?', 'Save');
    if (!ok) {
      out.append(el('div', 'warn', 'Not saved.'));
      return;
    }
  }

  /* The management addresses are never stored by Save while the image has
     the trial (mgmt-addr.sh): they go to the trial, which stores them only
     when the new address answers. The rest is written as always. */
  const net = netaddrActive() ? pairs.filter(([k]) => isNetKey(k)) : [];
  /* The script checks the STORED routes against the new addresses and refuses
     the trial when a gateway would leave the subnets, unless the same trial
     sets or clears the routes: so an address change with routes stored carries
     the list as edited (the page already judged it against these addresses). */
  if (net.length && !net.some(([k]) => k === 'LAN_ROUTES') && S.VALUES.LAN_ROUTES) {
    net.push(['LAN_ROUTES', S.VALUES.LAN_ROUTES]);
  }
  const rest = net.length ? pairs.filter(([k]) => !isNetKey(k)) : pairs;
  if (net.length) {
    const ip = (net.find(([k]) => k === 'LAN_IP_ADDR') || [])[1];
    const routesOnly = net.every(([k]) => k === 'LAN_ROUTES');
    const text = routesOnly
      ? 'The static routes are tried now, at once. This page stays: the addresses do not change. '
        + 'The stick goes back to the routes it has now after 90 seconds unless you press Keep. '
        + 'Nothing is stored until you do. Continue?'
      : 'The management address is tried now'
        + (ip ? `: the stick moves to ${ip}` : '')
        + '. The address it has now keeps working beside it, and this page opens the new one by '
        + 'itself when it answers (the browser asks for the password again there). The stick goes '
        + 'back to the old address after 90 seconds unless you press Keep on the new one. '
        + (net.some(([k]) => k === 'LAN_ROUTES') ? 'The static routes are tried with it. ' : '')
        + 'Nothing is stored until you do. Continue?';
    if (!(await confirmClass('live', text, routesOnly ? 'Try the routes' : 'Try the address'))) {
      out.append(el('div', 'warn', 'Not saved.'));
      return;
    }
  }
  const startNet = async () => {
    if (!net.length) return;
    if (await startTrial(net, out)) {
      for (const [k] of net) saved(k);
      renderAll();
    }
  };

  holdSave(true);
  try {
    if (opts.before && !(await opts.before(out))) return;
    let res = { results: [], needs: [], apply: 'none' };
    if (rest.some(([k]) => k !== '_confirm')) {
      res = await postConfig(rest);
      if (!res) return;
    }
    const written = [];
    /* Put back to the old value while the save ran, by hand or with Undo: no
       change against what was stored, but one against what is stored now. */
    const undone = [];

    for (const item of res.results || []) {
      if (!item.ok) out.append(failedLine(item.name, item.error));
      else if (!opts.terse) out.append(el('div', 'good', `${item.name} = ${item.value}`));
      if (!item.ok) continue;
      if (typed.has(item.name) && !edits.has(item.name)) {
        undone.push([item.name, S.VALUES[item.name] || (settingOf(item.name) || {}).unset || '']);
      }
      saved(item.name);
      written.push(item.name);
    }
    if (opts.terse && written.length) out.append(el('div', 'good', 'Saved.'));

    await readBack(res, out);
    if (undone.length) {
      for (const [k, v] of undone) if (!edits.has(k)) edits.set(k, v);
      dropIgnoredEdits();
      renderAll();
    }

    if (imageAware()) {
      await followUp(res, written, out, live, opts.applyNow);
      await startNet();
      return;
    }
    await startNet();

    /* A stock-based image: omci_app restarts, or the stick reboots. */
    if (res.apply === 'restart:omci') {
      const b = el('button', 'apply', 'Apply now: restarts OMCI, about 6 s, no reboot');
      b.onclick = (ev) => doApply(ev, 'omci');
      dropOffers('omci', out);
      OFFERS.set(b, { what: 'omci', note: null });
      out.append(b);
    } else if (res.apply === 'reboot') {
      /* Two different statements, and the daemon distinguishes them: a key
         known to be read only at boot, versus a key nothing in the image was
         seen reading at all. */
      out.append(el('div', 'warn', res.untraced
        ? 'Nothing in the image was seen reading these keys, so assume a ' +
          'reboot is needed. Nothing here reboots the stick for you.'
        : 'These keys are read at boot, so a reboot is needed for them to ' +
          'take effect. Nothing here reboots the stick for you.'));
    }
  } catch (e) {
    out.append(el('div', 'bad', String(e.message || e)));
  }
}

/* The buttons of OFFERS live in this page only, so a reload drops them. */
const UNREAD = 'The stored values could not be read back. Reload the page to see them, but first use any Apply now, '
  + 'Try again or Reboot shown here: a reload takes these buttons away.';

/* The stored values after a write, and the page drawn from them. When they
   cannot be read, what the write answered counts: it is stored and may still
   need its apply, so the caller goes on. */
async function readBack(res, out) {
  try {
    await readValues();
  } catch (e) {
    const stored = (res.results || []).filter((x) => x.ok).map((x) => [x.name, x.value]);
    S.VALUES = { ...S.VALUES, ...Object.fromEntries(stored) };
    out.append(el('div', 'warn', UNREAD));
  }
  renderAll();
}

/*
 * After a save on an image that says what each key costs: run the live
 * action, offer the other two. `written` is what actually stuck. `asked` false:
 * the save was not to apply OMCI at once, so a waiting VLAN change was not asked about.
 */
async function followUp(res, written, out, asked = true, applyNow = false) {
  /* The Settings page shows no script output. */
  const quiet = applyNow ? { raw: false } : undefined;
  const needs = res.needs || [];

  if (res.stock) {
    out.append(el('div', 'hint', 'Some of these keys are read only by the stock '
      + 'firmware in the other slot; nothing on this image changes.'));
  }
  if (needs.includes('network')) {
    const moves = written.includes('LAN_IP_ADDR') || written.includes('LAN_SUBNET');
    if (!moves || await confirmClass('live', 'The management address changes now, and this '
        + `page with it, to ${S.VALUES.LAN_IP_ADDR}. Continue?`, 'Change the address')) {
      await applyNetwork(out, moves);
    } else {
      out.append(el('div', 'warn', 'Saved, not applied: the address changes at the next '
        + 'reboot, or when you apply it.'));
      offer(out, 'network', 'live', 'Apply the addresses now', () => applyNetwork(out, true));
    }
  }
  /* First, so the services restarted below resolve with the new servers. The
     dns action restarts ntpd and syslogd itself, each only when its server is
     a host name, and says which ("apply: dns restarted: ntpd"): one that it
     restarted is not restarted a second time (ntpd twice in a row counts as a
     crash loop for respawn, and syslogd empties its log buffer each time).
     One it did not restart, or all of them when the dns action failed, still
     get their own action. */
  let restarted = [];
  if (needs.includes('dns')) {
    const done = await applyLive(out, 'dns', 'DNS servers applied.', undefined, 'restart');
    if (done && done.ok) restarted = dnsRestarted(done.output);
  }
  for (const [what, daemon] of [['syslog', 'syslogd'], ['ntp', 'ntpd'], ['igmp', 'igmpd']]) {
    if (needs.includes(what) && !restarted.includes(daemon)) await applyService(out, what, daemon);
  }
  if (needs.includes('sfp')) await applyLive(out, 'sfp', 'Applied. The router sees the new setting at its next read of the module.');
  if (needs.includes('mgmt-vlan')) {
    await applyLive(out, 'mgmt-vlan', 'Applied. The management VLAN is set in a moment; the untagged address is not touched.');
  }
  if (needs.includes('tz')) {
    await applyLive(out, 'tz', 'Applied. The time zone is set now; lines already in the log keep the time they were written with.');
  }
  if (needs.includes('pause')) await applyLive(out, 'pause', 'PAUSE toward the router is applied now.');
  if (needs.includes('mcast')) await applyLive(out, 'mcast', 'Applied. The multicast filter of the fibre side is set now.');
  if (needs.includes('omci')) {
    /* As written, not as read back: a failed read leaves the old values. */
    const now = Object.fromEntries((res.results || []).filter((x) => x.ok).map((x) => [x.name, x.value]));
    const cost = omciCost(written, {}, now);
    /* The own line settings went off, and no other key re-registers for sure. */
    const back = now[OWN_LINE] !== undefined && now[OWN_LINE] !== '1'
      && omciCost(written.filter((k) => k !== OWN_LINE)) !== 'internet';
    if (cost === 'internet' && back) {
      out.append(el('div', 'warn', 'Saved. The shared values take effect with Apply now. The line drops if omcid '
        + 'has to register again, as for another OMCC version.'));
      offer(out, 'omci', 'internet', 'Apply now', () => applyOmci(out, true));
    } else if (cost === 'unreported') {
      out.append(el('div', 'hint', 'Saved. Not reported to the OLT while the identity switch '
        + 'is off, so this save changes nothing on the line and offers no apply.'));
    } else if (cost === 'internet' && applyNow) {
      await applyOmci(out, true, false, quiet);
    } else if (cost === 'internet') {
      out.append(el('div', 'warn', 'Saved. These keys take effect when omcid '
        + 're-registers the ONU and the OLT provisions it again.'));
      offer(out, 'omci', 'internet', 'Apply now', () => applyOmci(out, true));
    } else if (!asked) {
      /* The key that re-registers the ONU was refused, and the rest is live. */
      offer(out, 'omci', 'live', 'Apply now', () => applyOmci(out, false, true), el('div', 'warn', waitingVlanRisk(S.VALUES)));
    } else {
      /* Only VLAN keys: omcid rebuilds the connections in place, nothing
         drops. Sent as live, so an identity change saved earlier and not
         applied is not taken along: omcid then applies nothing. */
      await applyOmci(out, false, true, quiet);
    }
  }
  if (needs.includes('reboot')) {
    out.append(el('div', 'warn', 'Saved. These keys are read only at boot.'));
    offer(out, 'reboot', 'reboot', 'Reboot', () => reboot(out));
  }
}

/* The stock masks have no settings row (the page never offers them), yet omcid
   reads three of their bits: 64 of OMCI_CUSTOM_ME makes the CTC capability
   entity, 256 there puts the VEIP in the slot of OMCI_VEIP_SLOT_ID, and 1 of
   OMCI_CUSTOM_MCAST strips the multicast tag, rebuilt in place. Any other bit,
   and 256 without a slot other than the default 6, changes nothing here. */
function maskCost(name, before, after) {
  const flipped = parseInt(before[name], 10) ^ parseInt(after[name], 10);
  if (name === 'OMCI_CUSTOM_MCAST') return flipped & 1 ? 'live' : null;
  if (name !== 'OMCI_CUSTOM_ME') return null;
  const slot = Number(after.OMCI_VEIP_SLOT_ID);
  const moves = slot >= 2 && slot <= 254 && slot !== 128 && slot !== 6;
  return flipped & 64 || (flipped & 256 && moves) ? 'internet' : null;
}

/* What applying the written keys `names` through omcid costs: 'internet' when
   one re-registers the ONU, 'live' when all are rebuilt in place, 'unreported'
   when the identity switch keeps every one from the OLT (omcid finds no
   difference in them: nothing drops), null when omcid reads none.
   `before` and `after` are the stored values around the write, for the masks;
   a save cannot change those. */
function omciCost(names, before = {}, after = {}) {
  const costs = names.map((k) => {
    /* Turning it on leaves nothing to apply. */
    if (k === OWN_LINE) {
      const to = after[k] !== undefined ? after[k] : S.VALUES[k];
      return to === '1' ? null : ownCost(to);
    }
    const set = settingOf(k);
    if (!set) return maskCost(k, before, after);
    if (set.action !== 'omci') return null;
    return !reportedNow(k) ? 'unreported' : set.apply === 'live' ? 'live' : 'internet';
  });
  return ['internet', 'live', 'unreported'].find((c) => costs.includes(c)) || null;
}

/* omcid compares the whole store with what it runs, so the full apply takes
   along what was saved before, which the page cannot see. */
const ALL_WAITING = 'It applies every OMCI change that is saved and not applied yet, an earlier one too.';

/* The offers on the page that were not used: button -> { what, note }, `what`
   the action of /api/apply (or reboot). Their values are stored, so no other
   save brings them back. */
const OFFERS = new Map();

/* Takes the offers for `what` off: all of them once it is applied, or those
   in `out` when a new one there takes their place. */
function dropOffers(what, out) {
  for (const [b, o] of [...OFFERS]) {
    if (o.what !== what || (out && b.parentNode !== out)) continue;
    OFFERS.delete(b);
    if (o.note) o.note.remove();
    b.remove();
  }
}

/* Puts an applyButton into `out`, under `note`, a line of its own that goes with it. */
function offer(out, what, cls, text, run, note = null) {
  dropOffers(what, out);
  const b = applyButton(cls, text, run);
  OFFERS.set(b, { what, note });
  if (note) out.append(note);
  out.append(b);
  return b;
}

/* What a Try again retries: its error line above goes with the next save, and
   two that failed would look the same. */
const RETRY = {
  network: 'addresses and routes', 'mgmt-vlan': 'management VLAN', dns: 'DNS servers', syslog: 'syslogd', ntp: 'ntpd',
  igmp: 'igmpd', sfp: 'router diagnostics', pause: 'PAUSE', mcast: 'multicast filter', tz: 'time zone', omci: 'OMCI changes',
};
const offerAgain = (out, what, cls, run) => offer(out, what, cls, 'Try again: ' + RETRY[what], run);

const EARLIER = 'Saved earlier and not applied from here yet:';

/* The OMCI apply of something stored elsewhere (the setup wizard, once it is
   closed), offered in the save bar. */
function offerLater(full) {
  const out = $('#saveout');
  offer(out, 'omci', full ? 'internet' : 'live', 'Apply now', () => applyOmci(out, full, !full), el('div', 'warn', EARLIER));
  refreshSaveBar();
}

/* Empties #saveout for the next save, or on Discard. What was offered there
   and not used still waits, so its button stays, with a line saying so. */
function clearAnswers(out = $('#saveout')) {
  const kept = [...OFFERS].filter(([b]) => b.parentNode === out);
  out.textContent = '';
  for (const [b, o] of kept) {
    o.note = el('div', 'warn', EARLIER);
    out.append(o.note, b);
  }
}

/* A button that says its class and asks before REBOOT or INTERRUPTS INTERNET. */
function applyButton(cls, text, run) {
  const b = el('button', 'apply cls-' + cls);
  b.type = 'button';
  b.append(document.createTextNode(text + ' '), costBadge(cls));
  b.onclick = async () => {
    if (cls === 'internet' && !(await confirmClass(cls, 'This takes the fibre service down: the '
        + 'ONU is deactivated, omcid clears its MIB, and the ONU ranges again and '
        + 'waits for the OLT to provision it. About ten seconds, then however long '
        + 'the OLT takes (typically under a minute). ' + ALL_WAITING + ' Continue?', 'Apply now'))) return;
    if (cls === 'reboot' && !(await confirmClass(cls, rebootWarning(), 'Reboot'))) return;
    const host = b.parentNode;
    const held = document.activeElement === b;
    b.disabled = true;
    const { note } = OFFERS.get(b) || {};
    OFFERS.delete(b);
    if (note) note.remove();
    await intoSaveout(async () => { try { await run(); } finally { b.remove(); if (held) focusAnswer(host); } });
  };
  return b;
}

/* The button that ran is gone, and the keyboard focus with it: put it on the
   answer, which a screen reader then reads, with a Try again as the next stop.
   Not when something else took the focus meanwhile (the setup wizard, a dialog). */
function focusAnswer(host) {
  const at = document.activeElement;
  if (!host || (at && at !== document.body)) return;
  const said = [...host.children].reverse().find((n) => /^div$/i.test(n.tagName));
  if (!said) return;
  said.tabIndex = -1;
  said.focus();
}

function confirmClass(cls, text, action) {
  return ask(text, {
    action,
    danger: cls === 'internet' || cls === 'reboot',
    badge: costBadge(cls),
    badgeText: `${'\u25AE'.repeat(CLASS_RANK[cls] || 0)} ${CLASS_LABEL[cls] || cls}`,
  });
}

/* Which slot a reboot comes back on, which is the whole question on a trial. */
function rebootWarning() {
  const env = S.FW.env || {};
  const trial = env.sw_active !== undefined && env.sw_commit !== undefined
    && env.sw_active !== env.sw_commit;
  return 'The stick reboots and the fibre service drops for about two minutes.'
    + (trial ? ` This is a trial of partition ${env.sw_active}: the reboot comes `
      + `back on partition ${env.sw_commit}, the committed one, not on this image.` : '')
    + ' Continue?';
}

/* Why /api/apply says no. Without an error or any output apply.sh was most
   likely cut off at the time confd gives it (it prints a line for its own failures),
   and what it started may still finish. */
const why = (res, seen = 'see above') => res.error || (String(res.output || '').trim() ? seen
  : 'apply.sh gave no answer, and it may still take effect');

async function applyNetwork(out, moves) {
  try {
    const r = await send('/api/apply', form({ what: 'network' }));
    const res = await r.json();
    if (res.output) out.append(el('pre', null, String(res.output).trim()));
    out.append(el('div', res.ok ? 'good' : 'bad', res.ok
      ? 'Addresses applied.' : 'Not applied: ' + why(res)));
    if (res.ok) dropOffers('network');
    else offerAgain(out, 'network', 'live', () => applyNetwork(out, moves));
    if (res.ok && moves && S.VALUES.LAN_IP_ADDR && S.VALUES.LAN_IP_ADDR !== location.hostname) {
      const a = el('a', 'fwbtn', `Continue on ${originOf(S.VALUES.LAN_IP_ADDR)}`);
      a.href = originOf(S.VALUES.LAN_IP_ADDR);
      const note = el('div', 'hint', '');
      out.append(note, a);
      /* Stored directly, so there is nothing to keep: open the new address
         as soon as it answers. */
      followAddresses([S.VALUES.LAN_IP_ADDR], (t) => { note.textContent = t; }, 60);
    }
  } catch (e) {
    /* The address moving under the request is one way this ends. */
    out.append(el('div', 'warn', 'No answer: if the address changed, the page '
      + `is now at ${originOf(S.VALUES.LAN_IP_ADDR)}.`));
    /* Another is a lost request: the address did not move then. */
    offerAgain(out, 'network', 'live', () => applyNetwork(out, moves));
  }
}

/* One action of /api/apply that asks nothing first. LIVE: apply.sh rereads the
   key and writes the kernel, the GPON MAC or a file at once (sfp, pause, mcast,
   tz, dns, mgmt-vlan). SERVICE RESTART (`cls` restart): it kills the daemon and
   init respawns it with the new setting. The fibre service is not touched, and
   apply.sh exits 1 when it did not take. The value is stored by then, so saving
   it again is not offered: a failed one offers itself again. */
async function applyLive(out, what, done, failed = 'Saved, but it was not applied', cls = 'live') {
  let res = null;
  try {
    const r = await send('/api/apply', form({ what }));
    res = await r.json();
    if (res.output) out.append(el('pre', null, String(res.output).trim()));
    out.append(el('div', res.ok ? 'good' : 'bad', res.ok ? done : failed + ': ' + why(res)));
  } catch (e) {
    out.append(el('div', 'bad', String(e.message || e)));
  }
  if (res && res.ok) {
    dropOffers(what);
    /* What the dns action restarted has read its own setting again, too. */
    const also = what === 'dns' ? dnsRestarted(res.output) : [];
    if (also.includes('ntpd')) dropOffers('ntp');
    if (also.includes('syslogd')) dropOffers('syslog');
  } else offerAgain(out, what, cls, () => applyLive(out, what, done, failed, cls));
  return res;
}

const applyService = (out, what, daemon) => applyLive(out, what, `${daemon} restarted with the new setting.`,
  `Saved, but ${daemon} was not restarted`, 'restart');

/* The daemons `apply.sh dns` says it restarted, from its output: the line
   "apply: dns restarted: ntpd syslogd" (or "...: nothing"). Empty when the
   line is absent, as from an older image: then ntp and syslog run as before. */
function dnsRestarted(output) {
  const m = /^apply: dns restarted:(.*)$/m.exec(String(output || ''));
  return m ? m[1].trim().split(/\s+/).filter((d) => d === 'ntpd' || d === 'syslogd') : [];
}

/* omcid rereads the store on SIGHUP (apply.sh omci sends it and reports what
   omcid did). `interrupts` says whether the keys re-register the ONU or only
   rebuild the connections in place. `live` asks omcid to apply nothing that
   re-registers (what=omci-live, apply.sh omci-live): with an identity change
   also waiting in the store it applies nothing (deferred), an image or a
   confd that cannot apply that way applies nothing either (unsupported; an
   older confd refuses the action with 400), and the page offers the apply
   that does. A live apply after one that left the ONU off the line (a
   failed activation) re-registers it all the same, and the answer says so
   (reregistered): the re-registration has started, it may still run.
   Answers 'ok', 'reregistered' (a live apply that re-registers), 'deferred',
   'unsupported', 'running' (a live one not done in time) or 'failed', for the wizard. `opts.raw` false leaves the script output out (the wizard shows
   the status lines only); `opts.then` runs once an offered apply worked,
   with true when the ONU re-registers: the full one, or a live retry that
   re-registered all the same. A failed apply offers itself again: the values
   are stored, so saving or restoring them again would not. `opts.hold` gets
   every button offered, and whether it is the full apply. */
async function applyOmci(out, interrupts, live, opts = {}) {
  const raw = opts.raw !== false;
  /* The full apply behind its confirmation, or the live one again. */
  /* opts.then gets whether the ONU re-registers: the full apply, or a
     live one that re-registered all the same. */
  const again = (full) => {
    const b = full
      ? offer(out, 'omci', 'internet', 'Apply now', async () => {
        if (await applyOmci(out, true, false, opts) === 'ok' && opts.then) opts.then(true);
      })
      : offerAgain(out, 'omci', 'live', async () => {
        const got = await applyOmci(out, false, true, opts);
        if ((got === 'ok' || got === 'reregistered') && opts.then) opts.then(got === 'reregistered');
      });
    if (opts.hold) opts.hold(b, full);
  };
  /* Not "in place" while waiting: a live apply may also be held for an
     identity change, or re-register the ONU (reregistered). */
  const simple = document.documentElement.dataset.mode === 'simple';
  out.append(el('div', 'warn', interrupts ? (simple ? 'Reconnecting to your provider…' : 'Re-registering the ONU…')
    : (simple ? 'Applying the change…' : 'Applying OMCI changes…')));
  try {
    const r = await send('/api/apply', form({ what: live ? 'omci-live' : 'omci' }));
    const res = await r.json();
    if (raw && res.output) out.append(el('pre', null, String(res.output).trim()));
    const unsupported = live && (res.unsupported || r.status === 400);
    if (live && (res.deferred || unsupported)) {
      out.append(el('div', 'warn', res.deferred
        ? 'Saved, not applied: an identity change saved earlier is waiting, and applying '
          + 'it re-registers the ONU. Apply now applies everything that waits, together.'
        : 'Nothing was applied: this image cannot apply VLAN keys on their own. '
          + 'Apply now applies all pending OMCI changes and re-registers the ONU.'));
      again(true);
      return res.deferred ? 'deferred' : 'unsupported';
    }
    const done = simple ? 'The connection line below says when it is back.'
      : 'The Status tab shows O5 and the Services tab the provisioned services once the OLT is done.';
    /* What apply.sh prints when omcid found no difference: ok, yet nothing
       ran. Also the answer of an omcid that does not read the key. */
    const none = /^apply: nothing changed in the store/m.test(String(res.output || ''));
    /* And what it prints, exit 0 too, when omcid is not done at its limit: a
       re-registration (normal, the OLT takes its time) or a rebuild in place. */
    const running = res.ok && /^apply: .*: still working after \d+ s/m.test(String(res.output || ''));
    if (running && !interrupts && !res.reregistered) {
      out.append(el('div', 'warn', 'Not finished yet: the OMCI daemon still works on it and carries on by itself. '
        + 'Try again in a moment says whether it is done.'));
      again(false);
      return 'running';
    }
    out.append(el('div', res.ok ? 'good' : 'bad', res.ok
      ? (running ? 'Started, and the ONU still registers. ' + done
        : none ? 'Nothing was waiting: the OMCI daemon finds no difference from what it runs.'
        : interrupts ? 'Applied. ' + done
        : res.reregistered
          ? 'Applied, and the ONU re-registers: the last apply left it off the line, '
            + 'so this one registers it again. ' + done
          : 'Applied without a re-registration.')
      : 'Apply failed: ' + why(res, raw ? 'see above' : 'apply.sh reported an error')));
    if (!res.ok) { again(!live); return 'failed'; }
    document.dispatchEvent(new Event('omci-applied'));
    /* A live one is refused while an identity change waits, so nothing does now. */
    dropOffers('omci');
    return live && res.reregistered ? 'reregistered' : 'ok';
  } catch (e) {
    out.append(el('div', 'bad', String(e.message || e)));
    again(!live);
    return 'failed';
  } finally {
    /* Whatever the answer: the rules may have changed, or still do. */
    document.dispatchEvent(new Event('omci-ran'));
  }
}

async function reboot(out) {
  try {
    const r = await send('/api/firmware', form({ action: 'reboot' }));
    const res = await r.json();
    if (res.ok) { followReboot(); return; }
    out.append(el('div', 'bad', res.error || 'The reboot was refused.'));
  } catch (e) {
    out.append(el('div', 'bad', String(e.message || e)));
  }
  offer(out, 'reboot', 'reboot', 'Reboot', () => reboot(out));
}

/* The legacy apply, kept for a stock-based image. */
async function doApply(ev, what) {
  await intoSaveout(() => legacyApply(ev, what));
}

async function legacyApply(ev, what) {
  const out = $('#saveout');
  const b = ev.target;
  const label = b.textContent;
  let applied = false;
  b.disabled = true;
  b.textContent = 'Restarting OMCI…';
  try {
    const r = await send('/api/apply', form({ what }));
    const res = await r.json();
    applied = res.applied === true;
    out.append(el('div', res.applied ? 'good' : 'bad',
      res.applied ? 'Applied: the OMCI daemon restarted and the ONU is re-registering.'
                  : 'Apply failed: ' + (res.error || 'unknown')));
  } catch (e) {
    out.append(el('div', 'bad', String(e.message || e)));
  }
  /* A failed one stays: the values are stored, so nothing else brings it back. */
  b.disabled = false;
  b.textContent = label;
  if (applied) { dropOffers('omci'); b.remove(); }
}

/* Writes the identity switch. False, with the reason in `out`, when it did not take. */
async function setIdentitySwitch(on, out) {
  const r = await send('/api/switch', form({ name: IDENTITY_SWITCH, on: on ? '1' : '0' }));
  const res = await r.json();
  if (!res.ok) { out.append(el('div', 'bad', res.error || 'refused')); return false; }
  S.FW.switches = { ...(S.FW.switches || {}), [IDENTITY_SWITCH]: res.on };
  renderIdentitySwitch();
  renderAll();
  return true;
}

/*
 * The ONU identity switch. omcid reports OMCI_SW_VER1/2, GPON_ONU_MODEL,
 * OMCC_VER, OMCI_VENDOR_PRODUCT_CODE, ONU_HW_VERSION and ONU_VENDOR_ID only while
 * /etc/config/omci-identity.on exists: a stick commonly ships with the stock
 * values already stored in the XML ones, so honouring them by default would
 * change what the OLT sees. Toggling it is INTERRUPTS INTERNET, because
 * omcid re-registers the ONU to make the OLT read them again.
 */
function renderIdentitySwitch() {
  const host = $('#identity-switch');
  host.textContent = '';
  if (!imageAware()) { host.hidden = true; return; }
  host.hidden = false;
  const on = identitySwitchOn();
  /* The state is the title; what it means sits behind the ?, like the rows below. */
  const text = el('div', 'switch-text');
  const titleText = on ? 'Reporting the stored identity' : 'Reporting the image defaults';
  const helpBox = el('div', 's-helpbox');
  helpBox.id = 'help-identity-switch';
  helpBox.append(el('p', 's-help', on
    ? 'The OLT is told the versions, model, hardware version, OMCC version and product code below. An empty key keeps the default.'
    : 'The OLT is told software version 0.0.0, the device id as model and hardware version, OMCC 128 and product code 15, whatever the keys below hold.'));
  helpBox.append(el('p', 's-help', 'Some OLTs provision a service only for the identity they '
    + 'expect: one they do not expect can leave the ONU in O5 with no service. Switching '
    + 'interrupts internet while the ONU registers again.'));
  const title = el('div', 's-title');
  title.append(el('strong', 's-name', titleText), createHelpToggle(helpBox, titleText));
  text.append(title, helpBox);
  const b = el('button', null, on ? 'Report the defaults' : 'Report the stored identity');
  b.type = 'button';
  b.onclick = async () => {
    b.disabled = true;
    const out = $('#identity-out');
    out.textContent = '';
    try {
      if (!(await setIdentitySwitch(!on, out))) return;
      out.append(el('div', 'warn', 'Switched. It takes effect when OMCI is applied.'));
      offer(out, 'omci', 'internet', 'Apply now', () => applyOmci(out, true));
    } catch (e) {
      out.append(el('div', 'bad', String(e.message || e)));
    } finally { b.disabled = false; }
  };
  const acts = el('div', 'switch-acts');
  acts.append(b, costBadge('internet'));
  host.append(text, acts);
}

export { refreshSaveBar, saveoutIdle, save, doApply, withPairs, encode, applyOmci, renderIdentitySwitch, offer, clearAnswers, offerLater, readBack, UNREAD, rebootWarning, followUp, omciCost, ALL_WAITING, dnsRestarted, saveValues, setIdentitySwitch };
