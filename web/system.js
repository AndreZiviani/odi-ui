/*
 * The System page of simple mode, on three subtabs: firmware (with restart),
 * backup and restore, and help. It holds no write of its own: the calls are
 * those of firmware.js and tools.js, and the backup and restore blocks are the
 * ones of Advanced, moved here while this page is up.
 */

import { $, el, get, ask } from './dom.js';
import { S, costBadge } from './state.js';
import { lastCheck } from './status.js';
import {
  slotKind, writeRefusal, askInstall, slotHolds, odiKernel, uploadImage, startWrite, whenFollowed, firmwarePost, followReboot, commitRunning,
} from './firmware.js';
import { uploadSizeProblem, tarProblem } from './validate.js';
import { tarKernel } from './slotfile.js';
import { downloadBundle, reportUrl, HELP_READ } from './tools.js';

/* Whether a step of an install is running. */
let BUSY = false;

const other = (run) => (run === '0' ? '1' : run === '1' ? '0' : undefined);

/* Whether a version can be installed from here: 'yes', or why not. What the
   other partition holds does not matter here: the question before the install
   says it. */
function installState(fw) {
  const env = fw.env || {};
  const target = other(env.sw_active);
  if (fw.write && fw.write.state === 'running') return 'writing';
  if (target === undefined) return 'unsure';
  if (env.sw_commit !== env.sw_active) return 'trial';
  return writeRefusal(fw, target) ? 'unsure' : 'yes';
}

const WHY_NOT = {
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
  $('#sys-install-go').disabled = BUSY;
  $('#sys-restart').disabled = BUSY || state === 'writing';
}

async function renderSystem() {
  paintSystem();
  try { S.FW = await get('/api/firmware'); } catch (e) { return; }
  paintSystem();
  const w = S.FW.write;
  /* The write may be followed by another view, which draws only itself. */
  if (w && w.state === 'running') {
    whenFollowed(w.slot, view()).then(async () => {
      try { S.FW = await get('/api/firmware'); } catch (e) { return; }
      paintSystem();
    });
  }
}

/* Why this file is not sent to the stick, or null. Anything but odi-oss is
   refused: this page would not start it. */
async function fileRefusal(file) {
  if (!file) return 'Pick the file first.';
  const bad = uploadSizeProblem(file.size) || tarProblem(new Uint8Array(await file.slice(0, 512).arrayBuffer()));
  if (bad) return bad;
  const kernel = tarKernel(new Uint8Array(await file.arrayBuffer()));
  return kernel.name && odiKernel(kernel.name) ? null : 'That file is not an odi-oss version, so nothing was sent to the stick.';
}

/* The file on the stick and its answer, or null: uploadImage says why. It is
   given the file that was read, not the picker, which can hold another one by now. */
const upload = (file) => new Promise((resolve) => {
  uploadImage({ file: { files: [file] }, out: $('#sys-out'), btn: $('#sys-install-go'), done: resolve, failed: () => resolve(null) });
});

/* One press: one question, then send the file, write the other partition,
   start it once, and restart. */
async function install() {
  if (BUSY) return;
  BUSY = true;
  $('#sys-out').textContent = '';
  paintSystem();
  try {
    const file = $('#sys-file').files && $('#sys-file').files[0];
    const why = await fileRefusal(file);
    if (why) { say('bad', why); return; }
    /* Read again: the question and the target must be what the stick holds now. */
    try { S.FW = await get('/api/firmware'); } catch (e) { say('bad', 'The stick did not answer. Nothing was changed.'); return; }
    paintSystem();
    if (installState(S.FW) !== 'yes') return;
    const target = other(S.FW.env.sw_active);
    const named = slotHolds(S.FW, target);
    if (!(await askInstall(S.FW, target, {
      keep: 'Keep this version',
      after: 'Writing takes about a minute and a half: do not cut the power. Then the stick restarts and the internet '
        + 'drops for about two minutes. Keep this page open until then, or the new version is not started.',
    }))) return;
    const up = await upload(file);
    /* The upload button is this one, and it is given back when the file is in. */
    paintSystem();
    if (!up) return;
    /* The question and the upload take a while: another tab can have written
       the other partition, or started a trial, meanwhile. */
    try { S.FW = await get('/api/firmware'); } catch (e) { say('bad', 'The stick did not answer, so nothing was written.'); return; }
    paintSystem();
    if (installState(S.FW) !== 'yes' || slotHolds(S.FW, target) !== named) {
      say('bad', 'The stick changed since you were asked, so nothing was written. Press Install again.');
      return;
    }
    if ((await startWrite(target, { sha256: up.sha256 }, view())) !== 'ok') return;
    /* The original firmware, once started, stays for good: only what reads back
       as odi-oss is started from here. */
    S.FW = await get('/api/firmware');
    if (slotKind(S.FW, target).kind !== 'odi') {
      say('bad', 'What was written is not an odi-oss version, so it was not started. The version you are running is unchanged; Advanced has the rest.');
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

function wireSystem() {
  $('#sys-install-go').onclick = install;
  $('#sys-keep').onclick = async () => { await commitRunning($('#sys-out')); await renderSystem(); };
  $('#sys-back').onclick = () => restart(restartQuestion('Go back to the previous version?', S.FW || {}), 'Go back');
  $('#sys-restart').onclick = () => restart(restartQuestion('Restart the stick?', S.FW || {}), 'Restart');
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

function resetSystem() { BUSY = false; }

export { installState, renderSystem, wireSystem, placeBackup, resetSystem, installing };
