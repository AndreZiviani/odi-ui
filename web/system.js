/*
 * The System page of simple mode: the firmware, backup and restore, restart,
 * reset and help. It holds no write of its own: the calls are those of
 * firmware.js, app.js (reset) and tools.js, and the backup and restore blocks
 * are the ones of Advanced, moved here while this page is up.
 */

import { $, el, get, ask } from './dom.js';
import { S, costBadge } from './state.js';
import { lastCheck } from './status.js';
import {
  slotKind, writeRefusal, uploadImage, startWrite, followWrite, firmwarePost, followReboot, commitRunning,
} from './firmware.js';
import { downloadBundle, reportUrl, HELP_READ } from './tools.js';

/* The file received by the stick, and whether a step of an install is running. */
let UPLOADED = null;
let BUSY = false;
let RESET = null;

const other = (run) => (run === '0' ? '1' : run === '1' ? '0' : undefined);

/* Whether a version can be installed from here: 'yes', or why not. The other
   place is written only when it holds odi-oss: anything else there, the
   original firmware first of all, is a way back that this page never replaces. */
function installState(fw) {
  const env = fw.env || {};
  const target = other(env.sw_active);
  if (fw.write && fw.write.state === 'running') return 'writing';
  if (target === undefined) return 'unsure';
  if (env.sw_commit !== env.sw_active) return 'trial';
  const kind = slotKind(fw, target).kind;
  if (kind !== 'odi') return kind === 'stock' ? 'stock' : 'unsure';
  return writeRefusal(fw, target) ? 'unsure' : 'yes';
}

const WHY_NOT = {
  stock: 'This stick keeps the original firmware it came with, as a way back. Installing a new version here would replace it, so that is done in Advanced, where the page asks first.',
  unsure: 'A new version cannot be installed from this page right now. Advanced says why.',
};

const WORDS = {
  starting: 'Installing. Do not cut the power.',
  written: 'Installed. Restarting to start it…',
  failed: 'The installation failed. The version you are running was not touched.',
  unknown: 'The installation ended without saying how it went. Do not restart yet: look in Advanced.',
  lost: 'Lost contact with the stick, so it is not known how the installation went. Reload once it answers.',
};
const view = () => ({ out: $('#sys-out'), log: false, words: WORDS });

const say = (cls, text) => $('#sys-out').append(el('div', cls, text));

function paintSystem() {
  const fw = S.FW || {};
  const env = fw.env || {};
  $('#sys-version').textContent = fw.running || 'Unknown';
  const trial = env.sw_active !== undefined && env.sw_commit !== undefined && env.sw_active !== env.sw_commit;
  $('#sys-trial').hidden = !trial;
  const state = installState(fw);
  $('#sys-install').hidden = state !== 'yes';
  $('#sys-noinstall').hidden = !WHY_NOT[state];
  $('#sys-why').textContent = WHY_NOT[state] || '';
  $('#sys-writing').hidden = state !== 'writing';
  $('#sys-install-go').hidden = !UPLOADED;
  $('#sys-install-go').disabled = $('#sys-upload').disabled = BUSY;
  $('#sys-restart').disabled = BUSY || state === 'writing';
  $('#sys-reset').disabled = BUSY || Boolean(fw.defaultauth);
  $('#sys-reset-locked').hidden = !fw.defaultauth;
  /* On a safe-mode boot a password is saved but not in use yet. */
  if (fw.defaultauth) {
    $('#sys-reset-locked').textContent = fw.authsaved
      ? 'This is a safe-mode boot: the reset is possible again after a restart.'
      : 'Set a password of your own for this page first: no backup is made while it answers to the built-in one.';
  }
}

async function renderSystem() {
  paintSystem();
  try { S.FW = await get('/api/firmware'); } catch (e) { return; }
  paintSystem();
  const w = S.FW.write;
  if (w && w.state === 'running') followWrite(w.slot, view()).then(paintSystem);
}

/* One press: write the other place, start it once, and restart. */
async function install() {
  if (!UPLOADED || BUSY) return;
  /* Read again: the question and the target must be what the stick holds now. */
  try { S.FW = await get('/api/firmware'); } catch (e) { say('bad', 'The stick did not answer. Nothing was changed.'); return; }
  paintSystem();
  if (installState(S.FW) !== 'yes') return;
  if (!(await ask(`Install ${UPLOADED.name}?\n\nThe stick writes it, which takes about a minute and a half: do not cut the power. `
      + 'Then it restarts, and the internet drops for about two minutes: keep this page open until then, or the new '
      + 'version is not started. If it does not start, the stick '
      + 'goes back to this one by itself. When it is back, press Keep this version.', { action: 'Install' }))) return;
  BUSY = true;
  $('#sys-out').textContent = '';
  paintSystem();
  try {
    const target = other((S.FW.env || {}).sw_active);
    if ((await startWrite(target, { sha256: UPLOADED.sha256 }, view())) !== 'ok') return;
    UPLOADED = null;
    /* The stock firmware, once started, stays for good: only odi-oss is
       started from here. */
    S.FW = await get('/api/firmware');
    if (slotKind(S.FW, target).kind !== 'odi') {
      say('bad', 'That file is not an odi-oss version, so it was not started. The version you are running is unchanged; Advanced has the rest.');
      return;
    }
    for (const action of ['try', 'reboot']) {
      const res = await firmwarePost(action, action === 'try' ? target : '');
      if (!res.ok) { say('bad', res.error || 'The stick refused, so it was not restarted.'); return; }
    }
    followReboot();
  } catch (e) {
    say('bad', String(e.message || e));
  } finally {
    BUSY = false;
    paintSystem();
  }
}

/* What a restart brings up besides the version that is running, in the words
   of this page: a trial goes back to the kept version, and a trial that is
   waiting starts now. The original firmware stays once it has started. */
function restartNote(fw) {
  const env = fw.env || {};
  const back = (p) => (slotKind(fw, p).kind === 'stock'
    ? 'the original firmware. This page is not part of it' : 'the previous version');
  const next = env.sw_tryactive;
  if ((next === '0' || next === '1') && next !== env.sw_active) {
    return slotKind(fw, next).kind === 'stock'
      ? ' A trial of the original firmware is waiting, so it starts that. This page is not part of it.'
      : ' A trial of another version is waiting, so it starts that one.';
  }
  if (env.sw_active === env.sw_commit) return '';
  return ` The version on trial is not kept: the stick comes back with ${back(env.sw_commit)}.`;
}

const restartQuestion = (head, fw) => `${head}\n\nThe stick restarts and the internet drops for about two minutes.${restartNote(fw)}`;

async function restart(text, action) {
  if (!(await ask(text, { action, danger: true, badge: costBadge('reboot') }))) return;
  $('#sys-out').textContent = '';
  try {
    const res = await firmwarePost('reboot', '');
    if (!res.ok) { say('bad', res.error || 'The restart was refused.'); return; }
    followReboot();
  } catch (e) {
    say('bad', String(e.message || e));
  }
}

const RESET_QUESTION = 'Reset the settings?\n\nKept: the management address, the VLAN, the PLOAM password, the serial number, '
  + 'the MAC address, the password of this page and the SSH keys.\n\nLost: the LOID and its password, and a few compatibility '
  + 'settings go back to their defaults.\n\nA backup downloads first.';

function wireSystem({ reset }) {
  RESET = reset;
  $('#sys-upload').onclick = () => {
    UPLOADED = null;
    paintSystem();
    uploadImage({ file: $('#sys-file'), out: $('#sys-out'), btn: $('#sys-upload'), done: (j, name) => {
      UPLOADED = { name, sha256: j.sha256 };
      paintSystem();
    } });
  };
  $('#sys-install-go').onclick = install;
  $('#sys-keep').onclick = async () => { await commitRunning($('#sys-out')); await renderSystem(); };
  $('#sys-back').onclick = () => restart(restartQuestion('Go back to the previous version?', S.FW || {}), 'Go back');
  $('#sys-restart').onclick = () => restart(restartQuestion('Restart the stick?', S.FW || {}), 'Restart');
  $('#sys-reset').onclick = () => RESET({
    btn: $('#sys-reset'), out: $('#sys-reset-out'), pass: $('#sys-reset-pass'), pass2: $('#sys-reset-pass2'),
    question: RESET_QUESTION, plain: true,
  });
  const diag = $('#sys-diag');
  const out = $('#sys-diag-out');
  diag.onclick = () => downloadBundle({ btn: diag, out }).catch((e) => out.append(el('div', 'bad', String(e.message || e))));
  const docs = $('#sys-docs');
  docs.setAttribute('href', HELP_READ[0][2]);
  const bug = $('#sys-report');
  const fill = () => bug.setAttribute('href', reportUrl((S.FW || {}).build || {}, lastCheck()));
  fill();
  /* Filled again when reached for: the versions and the state arrive late. */
  bug.onpointerdown = bug.onfocus = fill;
}

/* The backup and restore blocks live in one place: here while this page is
   up, in System, Backup for Advanced. */
function placeBackup(simple) {
  $(simple ? '#sys-backup' : '#backup-home').append($('#backup-pair'));
}

/* Closing the page between the write and the restart leaves it not started. */
const installing = () => BUSY;

function resetSystem() { UPLOADED = null; BUSY = false; }

export { installState, renderSystem, wireSystem, placeBackup, resetSystem, installing, RESET_QUESTION };
