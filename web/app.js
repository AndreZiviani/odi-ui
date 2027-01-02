/*
 * Entry point: wire the tabs, load everything the page renders from, and start
 * the status poll.
 *
 * The UI renders from /api/schema, so a new config key appears without touching
 * any of this.
 */

import { $, el, fail, clearFail, get, oneAtATime, ask, once, wireTheme, wireHelp, send } from './dom.js';
import { S, EDITS, readValues, pwGate, identityReported, imageAware, vlanTag, waitingVlanRisk } from './state.js';
import { liveFibreRates } from './overview.js';
import { markFresh, markFailed, checkStale, renderStatus, renderLinkCheck, renderRouterSay, renderPon, renderErrors, sections, lineFacts } from './status.js';
import { COUNTERPART, chooseMode, resolveHash, modeOf, showMode, homeFirmware } from './home.js';
import { wireSettings, renderSettings, settingsPending } from './settings.js';
import { wireLight, stopLight } from './light.js';
import { parsePorts } from './flow.js';
import { routerSay } from './lanes.js';
import { linkCheck, trackLink, omciState, unanswered, heldNow, deadEnd } from './linkcheck.js';
import { parseOmci, fetchMe, omciBusy } from './omci.js';
import { renderAll, showConfig, viewOf, renderDeviceNameFallback } from './config.js';
import { snapshotTaken, snapshotRows, snapshotState, snapshotOpen, writeFold } from './snapshot.js';
import { showVlan, vlanPoll } from './delivery.js';
import { save, refreshSaveBar, saveoutIdle, renderIdentitySwitch, offer, clearAnswers, applyOmci, omciCost, UNREAD } from './save.js';
import { renderFirmware, wireFirmware, renderTrial } from './firmware.js';
import { renderSystem, wireSystem, placeBackup, installing } from './system.js';
import { renderServices, laneTick, LANE_MS, parseServices, refusedRules } from './services.js';
import { renderMeBrowser } from './mebrowser.js';
import { renderTopology } from './topology.js';
import { renderPhone, wirePhone, hideSecrets } from './phone.js';
import { wireRestore, saveBackup } from './restore.js';
import { renderL2 } from './l2.js';
import { renderHosts, wireHosts, lockHosts } from './hosts.js';
import { renderTools, renderHelp } from './tools.js';
import { renderHostlink, renderBanner, wireHostlink, safeModeDefaultLogin, passwordSavedText, hostlinkNow, safeModeNow } from './hostlink.js';
import { renderNetaddr, wireNetaddr } from './netaddr.js';
import { renderIdentityTrial, identityTrialPhase, wireIdentityTrial } from './identitytrial.js';
import { checkForUpdate, wireUpdates, renderUpdateSwitch } from './updates.js';
import { passwordProblem, sshKeyProblem } from './validate.js';
import { wireWizard, wizardSeen, renderSetupEntry } from './wizard.js';

/*
 * Advanced has four sections, each with subtabs, and the location hash naming the pair:
 * #config/vlan, #system/logs. A bare #config lands on the first subtab.
 *
 * Both levels are ARIA tablists: arrow keys move between tabs and activate
 * them, Home and End jump to the ends, and only the selected tab is in the
 * tab order, so Tab goes from the tab row straight into its panel.
 *
 * Simple mode has three pages of its own: #home, #settings (with subtabs of
 * its own) and #maintenance (home.js).
 */
/* Old tab names, so a bookmark from before the regrouping still lands. */
const OLD = {
  advanced: 'config/stock', services: 'omci/services', mib: 'omci/mib',
  tools: 'system/logs', admin: 'system/access', firmware: 'system/firmware',
};

/* Settled by init() once the names of the settings are in, or cannot be had. A
   view named by the address is shown before that. */
let metaLoaded;
const META_READY = new Promise((done) => { metaLoaded = done; });

/* The differences from the first captured identity on screen, null while they
   are not known. Here because route() below can draw that view. */
let SNAP_DIFFERS = null;

/* What a view needs the first time it is shown. The OMCI and firmware views
   read the device, so they load on sight rather than at boot: seven forks of
   ~35 ms each is not something to spend before the status page has painted. */
const ON_SHOW = {
  'omci/services': () => renderServices(),
  'omci/topology': () => renderTopology(),
  'omci/mib': () => renderMeBrowser(),
  'omci/phone': () => renderPhone(),
  'system/firmware': () => { renderFirmware(); renderUpdateSwitch(); },
  'config/identity': () => renderIdentitySnapshot(),
  'config/vlan': () => showVlan(),
  'system/access': () => { renderSshKeys(); renderHosts(); },
  'system/logs': () => renderTools(),
  'system/help': () => renderHelp(),
};

function subsOf(tab) {
  return [...document.querySelectorAll(`#p-${tab} .subtabs [role=tab]`)].filter((b) => !b.hidden);
}

function select(list, on) {
  for (const b of list) {
    const me = b === on;
    b.setAttribute('aria-selected', me ? 'true' : 'false');
    b.tabIndex = me ? 0 : -1;
    const panel = document.getElementById(b.getAttribute('aria-controls'));
    if (panel) panel.hidden = !me;
  }
}

/* On a phone the row of subtabs scrolls sideways: bring the chosen one in,
   as a link can open one that is out of sight. */
function showSub(b) {
  const r = b.getBoundingClientRect?.();
  if (!r) return;
  const row = b.parentNode;
  const box = row.getBoundingClientRect();
  row.scrollLeft += r.left < box.left ? r.left - box.left : Math.max(0, r.right - box.right);
}

/* The setting an address names: #config/line/LOID, or #config/LOID. */
const keyIn = (h) => (/^config\/(?:[a-z]+\/)?([A-Z][A-Z0-9_]+)$/.exec(h) || [])[1];

function route() {
  let h = location.hash.replace(/^#/, '');
  /* No password set yet: the password block is the whole page, whatever the
     address says. The address is kept for when it opens. */
  GATED = pwGate();
  if (GATED) h = 'system/access';
  if (Object.hasOwn(OLD, h)) h = OLD[h];
  h = resolveHash(h);
  let [tab, sub] = h.split('/');
  /* On the subtab this firmware has it on. */
  const key = keyIn(h);
  if (key && viewOf(key)) [tab, sub] = viewOf(key).split('/');
  const top = [...document.querySelectorAll('.tabs [role=tab]')];
  select(top, top.find((b) => b.dataset.tab === tab));

  const subs = subsOf(tab);
  let view = tab;
  if (subs.length) {
    const on = subs.find((b) => b.dataset.sub === sub) || subs[0];
    select(subs, on);
    view = tab + '/' + on.dataset.sub;
    showSub(on);
  }
  VIEW = view;
  showMode(tab);
  if (tab === 'settings') renderSettings();
  placeBackup(tab === 'maintenance');
  /* The banner says it in the words of the mode. */
  if (S.FW) renderTrial();
  if (tab === 'maintenance') renderSystem();
  /* The password step is ready as it is, and its field cannot take the focus
     while the page is inert. */
  if (GATED || (SETTLED && !POLLED.includes(view))) loaded();
  if (view !== 'status') stopLight('Stopped when you left this view.');
  showAuth();
  /* Asked for by toPassword(): the field can take the focus once its view shows. */
  if (FOCUS_PASSWORD && view === 'system/access') { FOCUS_PASSWORD = false; $('#pw-pass').focus(); }
  /* Full help opens the field help, and only the Config tab has fields. */
  $('#helptoggle').hidden = tab !== 'config';
  /* The phone secrets live in memory only while that view is open. */
  if (view !== 'omci/phone') hideSecrets();
  if (tab === 'config' || key) showConfig(key);
  if (ON_SHOW[view]) ON_SHOW[view]();
}

let VIEW = 'status';
/* The views that the first status poll fills: the loading card waits for it. */
const POLLED = ['status', 'home'];
/* The loading card (index.html), with the page under it dimmed and inert. SETTLED:
   init() has drawn what it read at start, so a view other than Status is ready.
   LOAD_BROKEN: that read or init() failed, and the card stays with its Retry. */
let SETTLED = false;
let LOAD_BROKEN = false;
function loaded() {
  if (LOAD_BROKEN) return;
  $('#loading').hidden = true;
  $('main').inert = false;
}
/* The words and the Retry button are the business of the script in index.html.
   Said only where nothing tries again by itself. LEAVING: a request was answered
   401 and the sign-in page is on its way, which is not a failed load either. */
let LEAVING = false;
function loadFailed() {
  if (!LEAVING) document.dispatchEvent(new Event('odi-loadfail'));
}
let FOCUS_PASSWORD = false;
let GATED = false;
function showAuth() {
  const gate = pwGate();
  homeFirmware(S.FW && S.FW.running);
  document.body.classList.toggle('pwgate', gate);
  $('#pw-gate').hidden = !gate;
  /* What confd refuses while the default is in force (refuse_unless_set in
     http.c): adding an SSH key or a host name and the backup, and so the reset, which
     downloads a backup first. Only seen past the gate, so on a safe-mode
     boot after a save, where the default stays until the reboot. */
  const on = !!(S.FW && S.FW.defaultauth);
  /* confd asks for the current password only while one of its own is in
     force (routes.c, /api/password). */
  $('#pw-cur-row').hidden = on;
  $('#sshkey-locked').hidden = !on;
  $('#sshkey-add').disabled = on;
  lockHosts(on);
  renderLoginPonSwitch();
  $('#backup-locked').hidden = !on;
  $('#backup-go').disabled = on;
  $('#backup-plain').hidden = on;
  $('#backup-plain-help').hidden = on;
  $('#flash-locked').hidden = !on;
  /* Not while a download runs: restore.js holds the button then. */
  $('#flash-go').disabled = on || $('#flash-go').dataset.busy === '1';
  $('#reset-locked').hidden = !on;
  $('#reset-go').disabled = on;
  /* The gate came or went (a save, or the first read of the firmware): show
     the view it allows, with the focus in the password field when it came. */
  if (gate !== GATED) {
    if (gate) FOCUS_PASSWORD = true;
    route();
  }
}

/* The button between the two modes: the choice, and the page that answers to
   this one. An address without a name follows the choice, so it is named
   first, or Back would not return to what was here. */
function switchMode() {
  const [tab] = VIEW.split('/');
  chooseMode(modeOf(tab) === 'simple' ? 'advanced' : 'simple');
  if (!location.hash) globalThis.history?.replaceState(null, '', '#' + VIEW);
  go(COUNTERPART[tab]);
}

function go(view) {
  if (location.hash === '#' + view) route(); else location.hash = view;
}

/* Arrow keys, Home and End, on either level. */
function wireTablist(list, key) {
  list.addEventListener('keydown', (e) => {
    const tabs = [...list.querySelectorAll('[role=tab]')].filter((b) => !b.hidden);
    const i = tabs.indexOf(document.activeElement);
    if (i < 0) return;
    const j = e.key === 'ArrowRight' ? (i + 1) % tabs.length
      : e.key === 'ArrowLeft' ? (i - 1 + tabs.length) % tabs.length
      : e.key === 'Home' ? 0 : e.key === 'End' ? tabs.length - 1 : -1;
    if (j < 0) return;
    e.preventDefault();
    tabs[j].focus();
    tabs[j].click();
  });
  list.addEventListener('click', (e) => {
    const b = e.target.closest && e.target.closest('[role=tab]');
    if (b) key(b);
  });
}

for (const list of document.querySelectorAll('.tabs')) wireTablist(list, (b) => go(b.dataset.tab));
$('#modetoggle').onclick = switchMode;
for (const list of document.querySelectorAll('.subtabs')) {
  const tab = list.closest('.panel').id.slice(2);
  wireTablist(list, (b) => go(tab + '/' + b.dataset.sub));
}
window.addEventListener('hashchange', route);
route();

$('#filter').oninput = () => renderAll();
$('#save').onclick = save;
$('#services-reload').onclick = () => renderServices(true);
$('#topo-reload').onclick = () => renderTopology(true);
$('#pw-save').onclick = savePassword;
$('#identity-restore-confirm').onchange = () => { $('#identity-restore-go').disabled = !$('#identity-restore-confirm').checked; };
$('#identity-restore-go').onclick = restoreIdentitySnapshot;
$('#identity-keep-confirm').onchange = () => { $('#identity-keep-go').disabled = !$('#identity-keep-confirm').checked; };
$('#identity-keep-go').onclick = keepIdentitySnapshot;
$('#identity-snapshot-head').onclick = foldIdentitySnapshot;
$('#login-pon-toggle').onclick = toggleLoginPonSwitch;
$('#sshkey-add').onclick = addSshKey;
wireHosts();
wireLight(() => refresh());
$('#reset-go').onclick = () => resetConfig();
wireRestore();
wireSystem();
wirePhone();
wireTheme();
wireHelp();
wireFirmware();
wireHostlink();
wireNetaddr();
wireIdentityTrial();
wireWizard();
wireUpdates();
/* On demand, not on the poll: it is another diag fork and most visits to the
   status page do not need it. Both firmwares answer it: the stock diag, and
   odi-oss diag from its own L2 table readback, under the same command. */
$('#l2-load').onclick = renderL2;
/* The view changes on the hashchange, and route() focuses the field once it shows. */
function toPassword() {
  FOCUS_PASSWORD = true;
  go('system/access');
}
$('#safe-password').onclick = toPassword;
/* Help is a view like any other, so it would open as far down as the page left
   was read: start it at the top. Not for a click that opens a new tab. */
for (const a of [$('#help-open'), $('.help-link')]) {
  a.onclick = (e) => { if (!(e.ctrlKey || e.metaKey || e.shiftKey)) scrollTo(0, 0); };
}
/* Closing or reloading the tab with edits not saved asks first: they live in
   this page only. Not during a reboot, which reloads the page on purpose. */
window.addEventListener('beforeunload', (e) => {
  if ((EDITS.size || settingsPending() || installing()) && !S.REBOOTING) { e.preventDefault(); e.returnValue = ''; }
});
/* Discard takes back the edits; the answer of a request still running stays,
   and so does an apply that was offered and not used. */
$('#discard').onclick = () => {
  EDITS.clear();
  if (saveoutIdle()) clearAnswers();
  renderAll(); refreshSaveBar();
};
/* Dismiss (#saveout-dismiss) is wired in save.js, which knows what still runs. */

/*
 * Say so while the built-in credential is in force. The fallback exists so a
 * freshly flashed stick is reachable at all; leaving it in place is a
 * different decision, and one the operator has to be able to see they are
 * making.
 */
async function checkAuth(known) {
  try {
    /* At start the firmware came with /api/init; after a password change it
       is read again. */
    S.FW = known || await get('/api/firmware', { timeout: 60000 });
  } catch (e) { /* the banner is advisory; a failed read must not blank the page */ }
  showAuth();
  renderTrial();
}

/*
 * Change the credential this page authenticates with, creating the file if it
 * is not there. That last part is the point: the state this fixes is the state
 * of every factory-reset stick, and a credential that can only be set from a
 * shell is one that stays at its default.
 */
/* It writes the credential: one request at a time (once() in dom.js). */
function savePassword() { return once('#pw-save', savePasswordOnce); }

async function savePasswordOnce() {
  const out = $('#pw-out');
  out.textContent = '';
  const done = await changePassword({ user: $('#pw-user').value.trim(), pass: $('#pw-pass').value,
    again: $('#pw-pass2').value, current: $('#pw-cur').value }, out);
  if (!done) return;
  $('#pw-cur').value = '';
  $('#pw-pass').value = '';
  $('#pw-pass2').value = '';
  await afterPassword();
}

/* One credential write, for this form and the one of Settings. True once saved;
   afterPassword() reads again what the default login kept back. */
async function changePassword({ user, pass, again, current }, out) {
  /* The daemon checks the same rules, but a typo in a password with no repeat
     field is the one mistake it cannot catch: the credential is saved as typed
     and the next request answers 401. */
  const bad = passwordProblem(user, pass, again);
  if (bad) { out.append(el('div', 'bad', bad)); return false; }
  try {
    const r = await send('/api/password', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ user, password: pass, current }).toString(),
    });
    const j = await r.json();
    if (!j.ok) { out.append(el('div', 'bad', j.error || 'refused')); return false; }
    /* This browser stays signed in; confd has signed out every other one. */
    const [said, others] = passwordSavedText(user, hostlinkNow());
    out.append(el('div', 'good', said), el('div', null, others));
    return true;
  } catch (e) { out.append(el('div', 'bad', String(e.message || e))); return false; }
}

async function afterPassword() {
  try {
    /* confd leaves the identity and secret keys empty until a password is
       set (emit_values_for_caller in routes.c): read them before the gate lifts. */
    try {
      await readValues({ timeout: 10000 });
      renderAll();
    } catch (e) {
      /* The password is saved: a failed read must not leave the page locked.
         Said above every view: this one goes away with the gate. A later
         change of the password had the values already. */
      if (S.FW.defaultauth) fail('The settings could not be read again, so the serial number, the passwords, the LOID and the fixed entity answers look empty here. '
        + 'Reload the page before you change them.', 'values');
    }
    /* The safe-mode bar says whether a password is saved (defaultauth), so
       it is drawn again from the answer checkAuth just read. */
    await checkAuth();
    renderBanner();
  } catch (e) { fail(e); }
}

/*
 * SSH public keys for the device login. The list is the file as it is, so a
 * key added over ssh by hand shows up here too. A delete names the line number
 * the server reported and the line as it was listed, so that a list that is out
 * of date (a second tab, a change over ssh) removes nothing, where the number
 * alone would have removed whatever key holds that line now.
 */
/* The lines on the stick as last listed, for the duplicate check and for the
   warning before the last one is removed. */
let SSH_LINES = [];

/* The answer of a restore or keep, never left in a closed section. */
function sayRestore(text) {
  $('#identity-restore-result').textContent = text;
  $('#identity-snapshot').open = true;
}

/* A click on the summary line, before the browser flips the fold. Closing it
   puts the answer of a restore or keep away: it was in sight. */
function foldIdentitySnapshot() {
  const open = !$('#identity-snapshot').open;
  if (!open) $('#identity-restore-result').textContent = '';
  if (SNAP_DIFFERS) writeFold(open, SNAP_DIFFERS);
}

export async function renderIdentitySnapshot() {
  const box = $('#identity-snapshot');
  const rows = $('#identity-snapshot-rows');
  SNAP_DIFFERS = null;
  $('#identity-restore-confirm').checked = false;
  $('#identity-restore-go').disabled = true;
  $('#identity-keep-confirm').checked = false;
  $('#identity-keep-go').disabled = true;
  let j = null;
  try {
    [j] = await Promise.all([get('/api/identity-snapshot', { timeout: 10000 }), META_READY]);
  } catch (e) { /* no snapshot or older firmware */ }
  const there = !!(j && j.available && Array.isArray(j.keys));
  /* The answer of a restore or keep stays, also when the stick cannot be asked again. */
  const answer = !!$('#identity-restore-result').textContent;
  if (!there && !answer) { box.hidden = true; return; }
  const state = there ? snapshotState(j.keys) : null;
  const meta = $('#identity-snapshot-meta');
  meta.textContent = there ? snapshotTaken(j) : '';
  meta.hidden = !meta.textContent;
  rows.textContent = '';
  if (there) rows.append(...snapshotRows(j.keys));
  SNAP_DIFFERS = state && state.differs;
  const sum = $('#identity-snapshot-sum');
  sum.textContent = state ? state.said : 'could not check';
  sum.className = state && !state.differs.length ? 'snap-quiet' : 'warn';
  /* A redraw never closes it: only the owner does. */
  const wanted = !!state && snapshotOpen(state.differs);
  box.open = !!(box.open || wanted || answer);
  box.hidden = false;
}

async function restoreIdentitySnapshot() {
  const b = $('#identity-restore-go'), check = $('#identity-restore-confirm');
  if (!check.checked) return;
  if (EDITS.size) { sayRestore('Save or discard pending edits first.'); return; }
  b.disabled = check.disabled = true;
  try {
    const r = await send('/api/identity-snapshot', {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: '_confirm=identity',
    });
    const j = await r.json();
    let msg = j.ok ? 'Stored identity restored. Nothing has been applied.' :
      'Restore could be incomplete. Check saved settings before applying.';
    if (j.omci) msg += ' OMCI keys changed: apply.sh omci interrupts internet.';
    if (j.reboot) msg += ' The Ethernet MAC changed: it takes effect only after a reboot.';
    msg += ' Reload this page before editing again; apply or reboot only when ready.';
    sayRestore(msg);
    await renderIdentitySnapshot();
  } catch (e) { sayRestore('Restore result unknown. Reload and check the stored settings.'); }
  finally { check.checked = false; check.disabled = false; b.disabled = true; }
}

async function keepIdentitySnapshot() {
  const b = $('#identity-keep-go'), check = $('#identity-keep-confirm');
  if (!check.checked) return;
  b.disabled = check.disabled = true;
  try {
    const r = await send('/api/identity-snapshot', {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: '_confirm=identity&action=keep',
    });
    const j = await r.json();
    sayRestore(j.ok ? 'The current values are now the snapshot. Nothing else changed.' :
      'Could not keep the current values as the snapshot. Nothing was applied.');
    await renderIdentitySnapshot();
  } catch (e) { sayRestore('Result unknown. Reload and check the snapshot.'); }
  finally { check.checked = false; check.disabled = false; b.disabled = true; }
}

function renderLoginPonSwitch() {
  const sw = (S.FW || {}).switches || {};
  const supported = Object.hasOwn(sw, 'login-pon-state.on');
  $('#login-pon-block').hidden = !supported || !!S.FW.defaultauth;
  $('#login-pon-toggle').textContent = sw['login-pon-state.on'] ? 'Turn off' : 'Turn on';
}

async function toggleLoginPonSwitch() {
  const b = $('#login-pon-toggle');
  const out = $('#login-pon-out');
  const on = !!S.FW.switches['login-pon-state.on'];
  b.disabled = true;
  out.textContent = '';
  try {
    const r = await send('/api/switch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ name: 'login-pon-state.on', on: on ? '0' : '1' }).toString(),
    });
    const j = await r.json();
    if (!j.ok) { out.textContent = j.error || 'Could not save setting.'; return; }
    S.FW.switches['login-pon-state.on'] = j.on;
    renderLoginPonSwitch();
    out.textContent = j.on ? 'Fibre status is shown on sign-in.' : 'Fibre status is hidden on sign-in.';
  } catch (e) { out.textContent = 'Could not save setting.'; }
  finally { b.disabled = false; }
}

async function renderSshKeys() {
  const box = $('#sshkeys');
  box.textContent = '';
  try {
    const j = await get('/api/sshkeys');
    SSH_LINES = j.keys.map((k) => k.line);
    if (!j.keys.length) { box.append(el('p', 'hint', 'No keys yet: SSH accepts the root password only.')); return; }
    const t = el('ul', 'keylist');
    for (const k of j.keys) {
      const li = el('li');
      const parts = k.line.split(/\s+/);
      const blob = parts[1] || '';
      li.append(el('span', 'k-type', parts[0] || ''));
      li.append(el('span', 'k-blob mono', blob.length > 24 ? blob.slice(0, 12) + '\u2026' + blob.slice(-8) : blob));
      li.append(el('span', 'k-comment', parts.slice(2).join(' ')));
      const del = el('button', 'danger-quiet', 'Remove');
      del.type = 'button';
      del.setAttribute('aria-label', 'Remove key ' + (parts.slice(2).join(' ') || blob.slice(-8)));
      del.onclick = () => delSshKey(k.i, k.line);
      li.append(del);
      t.append(li);
    }
    box.append(t);
  } catch (e) { box.append(el('div', 'bad', String(e.message || e))); }
}

async function addSshKey() {
  const out = $('#sshkey-out');
  const key = $('#sshkey-new').value.trim();
  out.textContent = '';
  const bad = sshKeyProblem(key, SSH_LINES);
  if (bad) { out.append(el('div', 'bad', bad)); return; }
  try {
    const r = await send('/api/sshkeys', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ key }).toString(),
    });
    const j = await r.json();
    if (!j.ok) { out.append(el('div', 'bad', j.error || 'refused')); return; }
    $('#sshkey-new').value = '';
    out.append(el('div', 'good', 'Added. dropbear reads the file on every login; nothing to restart.'));
    await renderSshKeys();
  } catch (e) { out.append(el('div', 'bad', String(e.message || e))); }
}

export async function delSshKey(i, line) {
  const out = $('#sshkey-out');
  out.textContent = '';
  /* The only way into a keys-only stick, and a removal that cannot be undone
     from here: the key has to be pasted again. */
  if (!(await ask('Remove this key?\n\n'
      + (SSH_LINES.length <= 1
        ? 'It is the last one: on an image whose root password is locked, nothing else lets you log in over ssh. '
        : 'Whoever holds its private half can no longer log in. ')
      + 'To get it back you have to paste it again.\n\nContinue?', { action: 'Remove key', danger: true }))) return;
  try {
    const r = await send('/api/sshkeys', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ delete: String(i), line }).toString(),
    });
    const j = await r.json();
    /* Refused or not, the list is read again: a refusal is most often a list
       that no longer matches the file. */
    if (!j.ok) out.append(el('div', 'bad', j.error || 'refused'));
    await renderSshKeys();
  } catch (e) { out.append(el('div', 'bad', String(e.message || e))); }
}

/*
 * Reset the service config, backup first.
 *
 * The backup is fetched as a blob and handed to the browser BEFORE the
 * destructive call, and the reset does not run if that fails. A link the
 * operator is told to click first is not a precondition -- it is a hope, and
 * the whole reason this device has bricked sticks in the field is resets done
 * without one.
 */
async function resetConfig() {
  const out = $('#reset-out');
  const btn = $('#reset-go');

  out.textContent = '';
  if (!(await ask('Reset the service configuration to the image defaults?\n\n'
      + 'The keys in /etc/config_default.xml go back to their defaults: the four '
      + 'LOID keys are emptied, and DEVICE_TYPE, DUAL_MGMT_MODE and the three '
      + 'OMCI_CUSTOM masks are reset. OMCI_CUSTOM_ME goes back to 65536, which '
      + 'clears bit 64 (the CTC ONU capability entity) and bit 256 (the VEIP '
      + 'slot of OMCI_VEIP_SLOT_ID) that the OMCI daemon of this image acts on, '
      + 'so the ONU can look different to the OLT after OMCI is applied. The '
      + 'management IP, the VLAN, the PLOAM password, the serial number and the '
      + 'MAC keys are NOT touched.\n\nA backup downloads first.', { action: 'Back up and reset', danger: true }))) return;

  btn.disabled = true;
  let asked = false;
  try {
    /* The same backup as the Backup block: encrypted when a password is given. */
    const pw = $('#reset-pass').value;

    if (pw !== $('#reset-pass2').value) throw new Error('the two backup passwords differ; nothing was reset');
    out.append(el('div', null, 'Downloading a backup…'));
    const done = await saveBackup(pw);
    out.append(el('div', 'good', `Backup saved (${done.size} bytes${done.encrypted ? ', encrypted' : ', not encrypted'}).`));

    asked = true;
    const p = await send('/api/reset', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'store=cs&_confirm=reset',
    });
    const j = await p.json();
    if (j.output) out.append(el('pre', null, j.output.trim()));
    if (!j.ok) { out.append(el('div', 'bad', j.error || 'the reset reported a failure')); return; }
    const before = S.VALUES;
    try {
      await readValues();
      renderAll();
    } catch (e) {
      out.append(el('div', 'warn', UNREAD));
    }
    /* omcid reads the LOID keys and bits 64 and 256 of OMCI_CUSTOM_ME, and
       they apply the way every omcid key does; the rest of the reset keys
       are read only by the stock firmware. */
    out.append(el('div', 'warn', 'Written. The LOID keys and OMCI_CUSTOM_ME take '
      + 'effect when OMCI is applied or at the '
      + 'next reboot; the other reset keys are read only by the stock firmware.'));
    /* Live unless a key that re-registers the ONU is seen to have changed: omcid then
       says whether something else waits, and the page asks before that. */
    if (imageAware()) {
      const full = omciCost(Object.keys(S.VALUES).filter((k) => S.VALUES[k] !== before[k]),
        before, S.VALUES) === 'internet';
      offer(out, 'omci', full ? 'internet' : 'live', 'Apply now', () => applyOmci(out, full, !full),
        full ? null : el('div', 'warn', waitingVlanRisk(S.VALUES)));
    }
  } catch (e) {
    out.append(el('div', 'bad', String(e.message || e)));
    out.append(el('div', null, asked ? 'The reset may have been done: reload the page and look at the values.'
      : 'Nothing was reset.'));
  } finally {
    btn.disabled = false;
  }
}

/*
 * The link check's inputs beyond /api/status: what omcid says of itself and
 * how many GEM ports the MIB holds. Two omcicli runs, and a third while the
 * router gets no answer or nothing of it goes out, so at most once a minute and
 * only where they answer: the odi-oss image (its /api/status has onu_id) in O5,
 * the only state the stages that need them are checked in. While nothing goes
 * out, `mib` has the tables deadEnd() needs, read once for each MIB (`sync`: its
 * resets and its data sync count, which every change by the OLT moves).
 */
export const LINK = { T: null, omci: null, gem: undefined, refused: 0, dead: null, mib: null, sync: null, at: 0,
  say: { key: '', at: 0, read: 0, text: '' }, applies: 0 };
const LINK_OMCI_MS = 60000;
/* An apply can change the rules with no change of the MIB, also one that failed or still runs. */
document.addEventListener('omci-ran', () => { LINK.applies++; });
/* What is stored changed: the snapshot on screen is compared again. */
document.addEventListener('values-read', () => { if (!$('#identity-snapshot').hidden) renderIdentitySnapshot(); });
/* What a read of the status poll may take before it is given up (see refresh). */
const POLL_READ_MS = 60000;

export async function linkOmci(st, facts) {
  if (st.onu_id === undefined || !facts || facts.state !== 'O5') {
    /* LINK.at is kept: a line that flaps in and out of O5 still costs
       the two omcicli runs at most once a minute. */
    LINK.omci = null;
    LINK.gem = undefined;
    LINK.refused = 0;
    LINK.dead = LINK.mib = null;
    return;
  }
  if (Date.now() - LINK.at < LINK_OMCI_MS) return;
  LINK.at = Date.now();
  try {
    const s = await get('/api/omci?cmd=state', { timeout: POLL_READ_MS });
    LINK.omci = s.error ? null : omciState(s.raw);
    const m = await get('/api/omci?cmd=me&me=268', { timeout: POLL_READ_MS });
    LINK.gem = m.ok === false || m.error ? undefined : parseOmci(m.raw || '').instances.length;
  } catch (e) {
    LINK.omci = null;
    LINK.gem = undefined;
  }
  LINK.refused = 0;
  LINK.dead = null;
  const held = heldNow(LINK.T);
  if (!unanswered(LINK.T) && !held) return;
  /* The router line has this read: tried, also when it fails. */
  keepSay(null);
  /* An image without the verb refuses it: that is no answer about the line. */
  try {
    const s = parseServices((await get('/api/omci?cmd=services', { timeout: POLL_READ_MS })).raw);
    LINK.refused = refusedRules(s);
    keepSay(s);
    if (held && s) LINK.dead = await linkDead(s);
  } catch (e) { /* unknown, so nothing is said */ }
}

/*
 * The router line of the answer: what the VLAN rules in force ask of the router.
 * They change with the MIB, a restart and an apply, so one `services` run for each,
 * or none where linkOmci() has just made it. Only for a Status or Home view somebody
 * sees, and not while a view reads. A failed run is not repeated; rules that
 * are being rebuilt are read again with the next linkOmci(), a minute later.
 */
const sayKey = () => (LINK.omci && LINK.gem
  ? JSON.stringify([LINK.omci.mibSync, LINK.omci.resets && [LINK.omci.resets.olt, LINK.omci.resets.local], LINK.applies]) : '');
function keepSay(s, key = sayKey()) {
  LINK.say = { key: s && s.summary.rebuild_pending === '1' ? '' : key, at: LINK.at, read: Date.now(), text: s ? routerSay(s, S.VALUES) : '' };
}
export async function linkRouter(st = {}) {
  /* Rules read before this O5 began: the stick may have restarted since, with
     other settings and the MIB as it was. */
  const inO5 = /^\s*\d+\s*$/.test(String(st.in_state_s ?? '')) ? Number(st.in_state_s) * 1000 : Infinity;
  if (LINK.say.read < Date.now() - inO5) LINK.say.key = '';
  const key = sayKey();
  if (key && key !== LINK.say.key && LINK.at !== LINK.say.at && (VIEW === 'status' || VIEW === 'home') && !document.hidden && !omciBusy()) {
    let s = null;
    try { s = parseServices((await get('/api/omci?cmd=services', { timeout: POLL_READ_MS })).raw); } catch (e) { /* no line */ }
    keepSay(s, key);
  }
  return key && key === LINK.say.key ? LINK.say.text : '';
}

async function linkDead(services) {
  const pri = vlanTag(S.VALUES) !== null && /^[0-7]$/.test(S.VALUES.VLAN_MANU_TAG_PRI) ? Number(S.VALUES.VLAN_MANU_TAG_PRI) : null;
  const o = LINK.omci || {};
  const sync = JSON.stringify([o.mibSync, o.resets && [o.resets.olt, o.resets.local]]);
  if (!LINK.mib || LINK.sync !== sync) { LINK.mib = {}; LINK.sync = sync; }
  for (const me of ['47', '11', '329', ...(pri === null ? [] : ['130', '266'])]) {
    if (LINK.mib[me]) continue;
    const d = await fetchMe(me, undefined, { timeout: POLL_READ_MS });
    /* No answer, or one without the row count that ends each table: the others
       are not asked either, and the next minute tries again. */
    if (!d.ok || (d.rows === null && !d.truncated)) return null;
    LINK.mib[me] = d;
  }
  return deadEnd(services, LINK.mib, pri);
}

async function linkStatus(st) {
  const facts = lineFacts(st.raw);
  await linkOmci(st, facts);
  const ports = parsePorts(sections(st.raw)['mib dump counter port all'] || '');
  const say = await linkRouter(st);
  const { T, f } = trackLink(LINK.T, { facts, st, ports, omci: LINK.omci, gem: LINK.gem, at: Date.now(),
    refused: LINK.refused, dead: LINK.dead, identity: identityReported(), safe: safeModeNow(), trial: identityTrialPhase() });
  LINK.T = T;
  vlanPoll({ facts, st, ports, at: Date.now() });
  const r = f ? linkCheck(f) : null;
  renderLinkCheck(r);
  const stage = (k) => (r ? r.stages.find((s) => s.key === k).status : '');
  const up = stage('services') === 'ok';
  /* Services not read on a registered line: not known, which is not "not yet". */
  renderRouterSay(up ? say : '', up || (stage('registered') === 'ok' && stage('services') === 'unknown'));
}

/*
 * One status poll at a time. confd answers one request at a time, so a poll
 * that took longer than the 15 s between ticks had the next one queue behind
 * it, and the link check took its samples twice and out of order. A tick
 * that finds a poll still going is skipped; the next one comes 15 s later.
 * Each read of the poll gives up after POLL_READ_MS, so one that never gets
 * an answer cannot stop the polling for good. While the diagnostics bundle is
 * built (S.BUNDLING, tools.js) the ticks do nothing: confd answers nothing else.
 * The setup wizard's marker write
 * is not waited for: it has its own guard (wizard.js) and is advisory.
 */
export const refresh = oneAtATime(async () => {
  if (S.REBOOTING || S.BUNDLING) return;
  try {
    let st;
    try {
      st = await get('/api/status', { timeout: POLL_READ_MS });
      if (st.error) throw new Error(st.error);
    } catch (e) {
      /* No usable answer: the figures on screen are old from now on. */
      markFailed(performance.now());
      throw e;
    }
    renderStatus(st.raw, st.chip_temp, st);
    /* Home says nothing before the link check below. */
    if (VIEW !== 'home') loaded();
    /* After an outage it may be another boot: into safe mode, or out of it by itself. */
    const out = document.documentElement.dataset.stale;
    markFresh(performance.now());
    if (out) await renderHostlink();
    await linkStatus(st);
    loaded();
    clearFail('poll');
    /* The setup wizard decides from the same read: open, mark, or leave alone. */
    wizardSeen(lineFacts(st.raw)).then(() => clearFail('wizard'), (e) => fail(e, 'wizard'));
  } catch (e) {
    /* A poll that failed while the diagnostics bundle was being built is the
       stick being busy, not an error to put in the red box (tools.js). */
    /* While the loading card is up the red box says nothing, and the card does
       not say the load failed: the status is asked again by itself, in 3 s the
       first time and then every 15 s, and the card has its own words for a
       stick that stays silent. */
    if (!S.BUNDLING) { if ($('#loading').hidden) fail(e, 'poll'); else console.warn(e); }
  }
});

/*
 * The shared PON figure and the fibre-line rates, every second between the
 * status polls. The source is two file reads and two ioctls in confd and no
 * fork (/api/ponload), so this costs a fraction of what the status poll does,
 * which stays at 15 s for the optics, the link check and the rest. Only while
 * the Status view is on screen, one request at a time (confd answers one at a
 * time). The two figures are independent: an answer with either one is used.
 * An answer with neither (a stock slot, an older image) or a failed request
 * counts as a miss; three misses in a row pause the tick for a minute, then
 * it asks again, so one bad read never stops it for good and a stick without
 * the members is asked once a minute, not every second. Outside O5 the PON
 * section shows its dash.
 */
const PON_MS = 1000;
const PON_MISS_MAX = 3;
const PON_PAUSE_TICKS = 60;
let PON_BUSY = false;
let PON_MISS = 0;
let PON_PAUSE = 0;
async function ponTick() {
  if (PON_BUSY || S.REBOOTING || S.BUNDLING || document.hidden || VIEW !== 'status') return;
  if (PON_PAUSE > 0) { PON_PAUSE--; return; }
  PON_BUSY = true;
  let got = false;
  try {
    const p = await get('/api/ponload');
    const m = /\((O\d)\)/.exec(p.onu_state || '');
    renderPon(p, m ? m[1] : null);
    renderErrors(p);
    got = typeof p.ds_superframe === 'string';
    if (liveFibreRates(p) !== null || typeof p.pon_in_octets === 'string') got = true;
  } catch (e) { /* the status poll reports a stick that does not answer */ }
  finally { PON_BUSY = false; }
  PON_MISS = got ? 0 : PON_MISS + 1;
  if (PON_MISS >= PON_MISS_MAX) { PON_MISS = 0; PON_PAUSE = PON_PAUSE_TICKS; }
}

/*
 * A 401 from the stick means this browser's session ended: signed out in
 * another tab, confd restarted, or the session ran out. Every fetch the page
 * makes goes through here, so whichever one finds out first takes the page to
 * the sign-in page, keeping the view in the hash. Only the stick's own
 * answers count: a 401 from GitHub (the release check) is not ours.
 */
export function watchSession(g = globalThis) {
  const inner = g.fetch;
  if (typeof inner !== 'function' || inner.watched) return;
  const wrapped = async (...args) => {
    const r = await inner.apply(g, args);
    const loc = g.location;
    if (r && r.status === 401 && loc && typeof r.url === 'string'
        && (r.url.startsWith(loc.origin + '/') || r.url.startsWith('/'))) {
      LEAVING = true;
      loc.href = '/login' + (loc.hash || '');
    }
    return r;
  };
  wrapped.watched = true;
  g.fetch = wrapped;
}

/* The host link /api/init brought, for the first banner. */
let INIT_HOSTLINK = null;

(async function init() {
  /* Every module is here and runs: for the watcher in index.html. */
  $('#loading').dataset.app = '1';
  watchSession();
  try {
    /* Two requests, not nine: /api/static is the image files (tagged, so
       usually a 304) and /api/init what the device holds. confd answers one
       request at a time, so each one saved is a wait saved. */
    const [st, init] = await Promise.all([get('/api/static'), get('/api/init')]);
    S.SCHEMA = st.schema;
    S.DEFAULTS = st.defaults;
    S.VALUES = init.values;
    S.FW = init.firmware || {};
    INIT_HOSTLINK = init.hostlink || null;
    for (const m of st.meta) S.META[m.name] = m;
    metaLoaded();
    for (const r of st.settings) S.SETTINGS[r.name] = r;
    for (const c of st.consumers) S.CONS[c.name] = c;
    for (const b of st.baseline) S.BASELINE[b.name] = b.value;
    for (const f of st.features) (S.FEATURES[f.mask] ||= []).push(f);
    renderAll();
    renderIdentitySwitch();
  } catch (e) { metaLoaded(); LOAD_BROKEN = true; loadFailed(); renderDeviceNameFallback(); console.warn(e); }
  await checkAuth(S.FW);
  renderSetupEntry();
  /* The host-link banner, from what /api/init already brought. */
  await renderHostlink(INIT_HOSTLINK);
  showAuth();
  wireSettings({ changePassword, afterPassword });
  renderSettings();
  /* Any view but Status can be drawn from here. The card goes before it is
     drawn, as an address that names a setting gives it the focus. */
  SETTLED = true;
  if (!POLLED.includes(VIEW)) loaded();
  /* The view opened before there was anything to draw in it. */
  if (keyIn(location.hash.slice(1))) route(); else if (VIEW.startsWith('config')) showConfig();
  /* Signed in on a safe-mode boot with the default login, most likely to
     replace a lost password: open that form, unless the address already
     names a view. */
  if (safeModeDefaultLogin() && !location.hash.slice(1)) toPassword();
  /* The address trial: whether the image has it (Save and Restore then go through it) and a trial that
     is already running, which raises its dialog. Before the form is used. */
  await renderNetaddr();
  /* A trial of the ISP login, or how the last one ended. */
  renderIdentityTrial();
  /* Not awaited: a browser that cannot reach GitHub must not delay the page. */
  checkForUpdate();
  await refresh();
  /* Rates (switch, Forwarding, CPU) are the difference between two polls, so
     the first poll only shows "measuring". One extra poll 3 s later gives
     them a figure then instead of 15 s after the page opened. */
  setTimeout(refresh, 3000);
  /* A scrape is three forks of ~35 ms each on a ~300 BogoMIPS core, so this is
     deliberately unhurried. */
  setInterval(refresh, 15000);
  /* The age of the figures on screen, every 5 s and when the tab is shown
     again: no request, so it also runs while a poll waits for its answer
     (status.js, checkStale). Figures turn grey 35 to 40 s after the last
     good answer, or at once when a poll fails (refresh above). */
  const stale = () => checkStale(performance.now());
  setInterval(stale, 5000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) stale(); });
  setInterval(ponTick, PON_MS);
  setInterval(laneTick, LANE_MS);
})().catch((e) => { LOAD_BROKEN = true; loadFailed(); console.warn(e); });
