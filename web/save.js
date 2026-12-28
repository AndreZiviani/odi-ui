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

import { $, el, get, createHelpToggle, ask, send } from './dom.js';
import {
  S, EDITS, CLASS_LABEL, CLASS_RANK, costBadge, imageAware, settingOf,
  IDENTITY_SWITCH, identitySwitchOn, vlanRisk, leavesOltRules,
} from './state.js';
import { invalidEdits, onMgmtVlan, VLAN_KEYS } from './validate.js';
import { renderAll, markPending } from './config.js';
import { isNetKey, netaddrActive, startTrial, originOf, followAddresses } from './netaddr.js';
import { followReboot } from './firmware.js';
import { installedRules } from './services.js';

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

function saveoutIdle() { return saveoutBusy === 0; }

async function intoSaveout(run) {
  saveoutBusy++;
  refreshSaveBar();
  try { return await run(); } finally { saveoutBusy--; refreshSaveBar(); }
}

function refreshSaveBar() {
  const bar = $('#savebar');
  const n = EDITS.size;
  /* What a save answered stays until it is dismissed or the next save starts:
     an Apply now or Reboot it offers is the rest of that save, and the edits
     it wrote are gone from the count by then. */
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
  $('#save').disabled = bad.length > 0;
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
    const c = reportedNow(k) ? (settingOf(k) || {}).apply : null;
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

/* Every way out of a save, the early ones included, ends in refreshSaveBar():
   what it put into #saveout is only seen once the bar shows it. */
async function save() {
  const out = $('#saveout');
  out.textContent = '';
  await intoSaveout(async () => {
    try { await writeEdits(out); } finally { $('#save').disabled = false; }
  });
}

async function writeEdits(out) {
  const edited = [...EDITS.entries()];
  if (!edited.length) return;
  const pairs = withPairs(edited);

  if (!$('#confirmwrap').hidden && !$('#confirm').checked) {
    out.append(el('div', 'bad', 'Identity keys need the confirmation ticked.'));
    return;
  }

  /* The red marking on a field used to be the only consequence of an invalid
     value: save() never consulted it and POSTed anyway. The daemon rejects
     these too, but saying so here means the whole batch is not sent to find
     out. */
  const bad = invalidEdits();
  if (bad.length) {
    for (const [name, why] of bad) {
      out.append(el('div', 'bad', `${name}: ${why}`));
    }
    return;
  }
  if ($('#confirm').checked) pairs.push(['_confirm', 'identity']);

  /* The VLAN keys apply the moment they are saved, so this is the last
     point to say that a value can stop the traffic. */
  if (imageAware()) {
    const after = { ...S.VALUES, ...Object.fromEntries(pairs) };
    const leaves = leavesOltRules(S.VALUES, after);
    /* One save at a time while that is read; save() turns it on again. */
    if (leaves) $('#save').disabled = true;
    const risk = vlanRisk(S.VALUES, after, leaves ? await installedRules() : null);
    if (risk && !(await confirmClass(pairs.some(([k]) => k === 'SVLAN_TPID_8100') ? 'reboot' : 'live', risk + ' Continue?', 'Save'))) {
      out.append(el('div', 'warn', 'Not saved.'));
      return;
    }
  }

  /* Changing the management VLAN from a page opened over that VLAN cuts this
     very connection a second after the answer. Said before the save, not after. */
  if (pairs.some(([k]) => VLAN_KEYS.includes(k)) && onMgmtVlan(location.hostname)) {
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
      for (const [k] of net) EDITS.delete(k);
      renderAll();
    }
  };

  $('#save').disabled = true;
  try {
    let res = { results: [], needs: [], apply: 'none' };
    if (rest.some(([k]) => k !== '_confirm')) {
      const r = await send('/api/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: encode(rest),
      });
      if (r.status === 401) { location.href = '/login'; return; }
      res = await r.json();
    }
    const written = [];

    for (const item of res.results || []) {
      const line = el('div', item.ok ? 'good' : 'bad');
      line.textContent = item.ok
        ? `${item.name} = ${item.value}`
        : `${item.name}: ${item.error}`;
      out.append(line);
      if (item.ok) { EDITS.delete(item.name); written.push(item.name); }
    }

    S.VALUES = await get('/api/values');
    renderAll();

    if (imageAware()) {
      await followUp(res, written, out);
      await startNet();
      return;
    }
    await startNet();

    /* A stock-based image: omci_app restarts, or the stick reboots. */
    if (res.apply === 'restart:omci') {
      const b = el('button', 'apply', 'Apply now: restarts OMCI, about 6 s, no reboot');
      b.onclick = (ev) => doApply(ev, 'omci');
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

/*
 * After a save on an image that says what each key costs: run the live
 * action, offer the other two. `written` is what actually stuck.
 */
async function followUp(res, written, out) {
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
      out.append(applyButton('live', 'Apply the addresses now', () => applyNetwork(out, true)));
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
    const done = await applyLive(out, 'dns', 'DNS servers applied.');
    if (done && done.ok) restarted = dnsRestarted(done.output);
  }
  for (const [what, daemon] of [['syslog', 'syslogd'], ['ntp', 'ntpd'], ['igmp', 'igmpd']]) {
    if (needs.includes(what) && !restarted.includes(daemon)) await applyService(out, what, daemon);
  }
  if (needs.includes('sfp')) await applySfp(out);
  if (needs.includes('mgmt-vlan')) {
    await applyLive(out, 'mgmt-vlan', 'Applied. The management VLAN is set in a moment; the untagged address is not touched.');
  }
  if (needs.includes('tz')) {
    await applyLive(out, 'tz', 'Applied. The time zone is set now; lines already in the log keep the time they were written with.');
  }
  if (needs.includes('pause')) await applyLive(out, 'pause', 'PAUSE toward the router is applied now.');
  if (needs.includes('mcast')) await applyLive(out, 'mcast', 'Applied. The multicast filter of the fibre side is set now.');
  /* A key omcid reports only while the identity switch is on changes
     nothing on the line while it is off: omcid finds no difference, so
     there is nothing to apply and nothing drops. */
  const omciKeys = written.filter((k) => (settingOf(k) || {}).action === 'omci');
  const unreported = omciKeys.filter((k) => !reportedNow(k));
  if (needs.includes('omci') && unreported.length && unreported.length === omciKeys.length) {
    out.append(el('div', 'hint', 'Saved. Not reported to the OLT while the identity switch '
      + 'is off, so nothing changes on the line and there is nothing to apply.'));
  } else if (needs.includes('omci')) {
    if (res.interrupts && omciKeys.some((k) => reportedNow(k)
        && (settingOf(k) || {}).apply === 'internet')) {
      out.append(el('div', 'warn', 'Saved. These keys take effect when omcid '
        + 're-registers the ONU and the OLT provisions it again.'));
      out.append(applyButton('internet', 'Apply now', () => applyOmci(out, true)));
    } else {
      /* Only VLAN keys: omcid rebuilds the connections in place, nothing
         drops. Sent as live, so an identity change saved earlier and not
         applied is not taken along: omcid then applies nothing. */
      await applyOmci(out, false, true);
    }
  }
  if (needs.includes('reboot')) {
    out.append(el('div', 'warn', 'Saved. These keys are read only at boot.'));
    out.append(applyButton('reboot', 'Reboot', () => reboot(out)));
  }
}

/* Whether omcid reports a key now: the identity ones only with the switch on. */
function reportedNow(name) {
  const set = settingOf(name);
  return !(set && /omci-identity\.on/.test(set.reader)) || identitySwitchOn();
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
        + 'the OLT takes (typically under a minute). Continue?', 'Apply now'))) return;
    if (cls === 'reboot' && !(await confirmClass(cls, rebootWarning(), 'Reboot'))) return;
    b.disabled = true;
    await intoSaveout(async () => { try { await run(); } finally { b.remove(); } });
  };
  return b;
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

async function applyNetwork(out, moves) {
  try {
    const r = await send('/api/apply', form({ what: 'network' }));
    const res = await r.json();
    if (res.output) out.append(el('pre', null, String(res.output).trim()));
    out.append(el('div', res.ok ? 'good' : 'bad', res.ok
      ? 'Addresses applied.' : 'Not applied: ' + (res.error || 'see above')));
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
  }
}

/* SERVICE RESTART: apply.sh kills the daemon, init respawns it with the new
   setting. Nothing to confirm, the fibre service is not touched. */
async function applyService(out, what, daemon) {
  try {
    const r = await send('/api/apply', form({ what }));
    const res = await r.json();
    if (res.output) out.append(el('pre', null, String(res.output).trim()));
    out.append(el('div', res.ok ? 'good' : 'bad', res.ok
      ? `${daemon} restarted with the new setting.`
      : `Saved, but ${daemon} was not restarted: ` + (res.error || 'see above')));
  } catch (e) {
    out.append(el('div', 'bad', String(e.message || e)));
  }
}

/* LIVE: apply.sh sfp re-reads SFP_HOST_DDM and turns the host-side SFP EEPROM
   on or off. The fibre service is not touched; apply.sh exits 1 when the
   kernel did not take it. */
async function applySfp(out) {
  try {
    const r = await send('/api/apply', form({ what: 'sfp' }));
    const res = await r.json();
    if (res.output) out.append(el('pre', null, String(res.output).trim()));
    out.append(el('div', res.ok ? 'good' : 'bad', res.ok
      ? 'Applied. The router sees the new setting at its next read of the module.'
      : 'Saved, but it was not applied: ' + (res.error || 'see above')));
  } catch (e) {
    out.append(el('div', 'bad', String(e.message || e)));
  }
}

/* LIVE: apply.sh pause re-reads HOST_PAUSE, apply.sh mcast re-reads
   GPON_MCAST_DROP and apply.sh tz re-reads POSIX_TZ_STRING; each writes the kernel or the GPON MAC at once, with no
   restart, and exits 1 when the write did not take (mcast also when the fibre
   service has not finished its boot replay). */
async function applyLive(out, what, done) {
  try {
    const r = await send('/api/apply', form({ what }));
    const res = await r.json();
    if (res.output) out.append(el('pre', null, String(res.output).trim()));
    out.append(el('div', res.ok ? 'good' : 'bad', res.ok
      ? done : 'Saved, but it was not applied: ' + (res.error || 'see above')));
    return res;
  } catch (e) {
    out.append(el('div', 'bad', String(e.message || e)));
    return null;
  }
}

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
   'unsupported' or 'failed', for the wizard. `opts.raw` false leaves the script output out (the wizard shows
   the status lines only); `opts.then` runs once an offered apply worked,
   with true when the ONU re-registers: the full one, or a live retry that
   re-registered all the same. With `opts.retry`, a failed apply
   offers itself again, and `opts.hold` gets every button offered, before
   it is shown. */
async function applyOmci(out, interrupts, live, opts = {}) {
  const raw = opts.raw !== false;
  /* The full apply behind its confirmation, or the live one again. */
  /* opts.then gets whether the ONU re-registers: the full apply, or a
     live one that re-registered all the same. */
  const offer = (full) => {
    const b = full
      ? applyButton('internet', 'Apply now', async () => {
        if (await applyOmci(out, true, false, opts) === 'ok' && opts.then) opts.then(true);
      })
      : applyButton('live', 'Try again', async () => {
        const got = await applyOmci(out, false, true, opts);
        if ((got === 'ok' || got === 'reregistered') && opts.then) opts.then(got === 'reregistered');
      });
    if (opts.hold) opts.hold(b);
    out.append(b);
  };
  /* Not "in place" while waiting: a live apply may also be held for an
     identity change, or re-register the ONU (reregistered). */
  out.append(el('div', 'warn', interrupts ? 'Re-registering the ONU…'
    : 'Applying OMCI changes…'));
  try {
    const r = await send('/api/apply', form({ what: live ? 'omci-live' : 'omci' }));
    const res = await r.json();
    if (raw && res.output) out.append(el('pre', null, String(res.output).trim()));
    const unsupported = live && (res.unsupported || r.status === 400);
    if (live && (res.deferred || unsupported)) {
      out.append(el('div', 'warn', res.deferred
        ? 'Saved, not applied: an identity change saved earlier is waiting too, and '
          + 'applying it re-registers the ONU. Both take effect together.'
        : 'Saved, not applied: this image cannot apply VLAN keys on their own. '
          + 'Apply now applies all pending OMCI changes and re-registers the ONU.'));
      offer(true);
      return res.deferred ? 'deferred' : 'unsupported';
    }
    const done = 'The Status tab shows O5 and the Services tab the '
      + 'provisioned services once the OLT is done.';
    out.append(el('div', res.ok ? 'good' : 'bad', res.ok
      ? (interrupts ? 'Applied. ' + done
        : res.reregistered
          ? 'Applied, and the ONU re-registers: the last apply left it off the line, '
            + 'so this one registers it again. ' + done
          : 'Applied without a re-registration.')
      : 'Apply failed: ' + (res.error || (raw ? 'see above' : 'apply.sh reported an error'))));
    if (!res.ok && opts.retry) offer(!live);
    if (!res.ok) return 'failed';
    document.dispatchEvent(new Event('omci-applied'));
    return live && res.reregistered ? 'reregistered' : 'ok';
  } catch (e) {
    out.append(el('div', 'bad', String(e.message || e)));
    if (opts.retry) offer(!live);
    return 'failed';
  }
}

async function reboot(out) {
  try {
    const r = await send('/api/firmware', form({ action: 'reboot' }));
    const res = await r.json();
    if (!res.ok) { out.append(el('div', 'bad', res.error || 'The reboot was refused.')); return; }
    followReboot();
  } catch (e) {
    out.append(el('div', 'bad', String(e.message || e)));
  }
}

/* The legacy apply, kept for a stock-based image. */
async function doApply(ev, what) {
  await intoSaveout(() => legacyApply(ev, what));
}

async function legacyApply(ev, what) {
  const out = $('#saveout');
  ev.target.disabled = true;
  ev.target.textContent = 'Restarting OMCI…';
  try {
    const r = await send('/api/apply', form({ what }));
    const res = await r.json();
    out.append(el('div', res.applied ? 'good' : 'bad',
      res.applied ? 'Applied: the OMCI daemon restarted and the ONU is re-registering.'
                  : 'Apply failed: ' + (res.error || 'unknown')));
  } catch (e) {
    out.append(el('div', 'bad', String(e.message || e)));
  } finally {
    ev.target.remove();
  }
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
      const r = await send('/api/switch', form({ name: IDENTITY_SWITCH, on: on ? '0' : '1' }));
      const res = await r.json();
      if (!res.ok) { out.append(el('div', 'bad', res.error || 'refused')); return; }
      S.FW.switches = { ...(S.FW.switches || {}), [IDENTITY_SWITCH]: res.on };
      renderIdentitySwitch();
      renderAll();
      out.append(el('div', 'warn', 'Switched. It takes effect when OMCI is applied.'),
        applyButton('internet', 'Apply now', () => applyOmci(out, true)));
    } catch (e) {
      out.append(el('div', 'bad', String(e.message || e)));
    } finally { b.disabled = false; }
  };
  const acts = el('div', 'switch-acts');
  acts.append(b, costBadge('internet'));
  host.append(text, acts);
}

export { refreshSaveBar, saveoutIdle, save, doApply, withPairs, encode, applyOmci, renderIdentitySwitch, applyButton, rebootWarning, followUp, reportedNow, dnsRestarted };
