/*
 * The ISP login (serial number, PLOAM password, LOID and its password) as a
 * trial (odi-oss identity-trial.sh).
 *
 * A wrong one leaves the line down until someone sets it back, so while the
 * image has the trial a Save of these four keys stores nothing: the stick
 * registers with the new values, and stores them itself once the line held for
 * ten minutes, or goes back to the stored ones. That can take a quarter of an
 * hour, so it is a band in the header and not a dialog: the rest of the page
 * stays usable meanwhile. What the band says comes from the script alone
 * (its status, through /api/identity-trial), so a reload or another browser
 * shows the same.
 */

import { errorText, phrase, textNode, message, trText, setText } from './i18n.js';
import { $, el, get, ask, send } from './dom.js';
import { S, EDITS, readValues, CLASS_LABEL, CLASS_RANK, costBadge, imageAware, settingOf } from './state.js';
import { renderAll } from './config.js';

const KEYS = ['GPON_SN', 'GPON_PLOAM_PASSWD', 'LOID', 'LOID_PASSWD'];
const POLL_MS = 5000;
const SEEN = 'odi-idtrial-seen';   /* the last result dismissed in this browser */
let T = null;          /* the last status, null on an image without the trial */
let timer = 0;
let asked = null;      /* { what, phase }: a keep or revert the stick took, until the phase moves */
let tried = [];        /* what this page tried: back in the fields when it was not stored */

/* Whether a Save in Config, Line is a trial: not in a safe-mode boot (trySaved). */
const identityTrialActive = () => !!T && T.safe_mode_boot !== '1';
const steady = (st) => st.phase === 'steady';
/* Something on the stick will end this trial. */
const running = (st) => !steady(st) && st.watcher !== 'none';

/* The phase of a trial that runs, '' without one, for the link check. */
const identityTrialPhase = () => (T && running(T) ? T.phase : '');

const labels = (names) => phrase(() => names.map((k) =>
  message('field.' + k + '.label', (S.META[k] || {}).label || k)).join(', ').replace(/, ([^,]*)$/, trText('common.lastInList')` and $1`));
const minutes = (s) => { const n = Math.max(1, Math.round(s / 60)); return n === 1 ? trText('identitytrial.aMinute')`a minute` : trText('identitytrial.minutes')`${n} minutes`; };

/* Why a trial went back; a reason not here is shown as the stick names it. */
const WHY = {
  asked: '',
  refused: trText('identitytrial.theOltRefusedTheNew')` The OLT refused the new login.`,
  timeout: trText('identitytrial.theStickDidNotReach')` The stick did not reach O5 with the new login in time.`,
  no_light: trText('identitytrial.thereWasNoLightFrom')` There was no light from the OLT.`,
  no_services: trText('identitytrial.theOltTookTheNew')` The OLT took the new login but set up no service.`,
  sn_not_applied: trText('identitytrial.theStickCouldNotSet')` The stick could not set the new serial number.`,
  pw_not_applied: trText('identitytrial.theStickCouldNotSetthe')` The stick could not set the new PLOAM password.`,
  mib_reset_loop: trText('identitytrial.theOltStartedItsSetup')` The OLT started its setup over and over with the new login.`,
  line_down: trText('identitytrial.theLineWasDownWhen')` The line was down when the new login was to be stored.`,
  omcid_restarted: trText('identitytrial.theOmciDaemonRestartedDuring')` The OMCI daemon restarted during the trial.`,
  no_answer: trText('identitytrial.theOmciDaemonDidNot')` The OMCI daemon did not finish the change.`,
  store_changed: trText('identitytrial.anotherLoginWasSavedDuring')` Another login was saved during the trial, and that one counts.`,
};
const why = (st) => (st.reason in WHY ? WHY[st.reason] : st.reason ? trText('identitytrial.theChangeFailed')` The change failed (${st.reason}).` : '');

/*
 * What the band says and offers for a status: { head, text, bad, keep, back,
 * dismiss }, or null when there is nothing to say. Pure.
 */
function trialView(st, want = null) {
  const names = labels(String(st.keys || '').split(',').filter(Boolean));
  const left = Number(st.seconds_left);
  const dead = !running(st);
  const v = (head, text, o = {}) => ({ head, text, bad: false, keep: false, back: false, dismiss: false, ...o });

  if (st.phase === 'applying') {
    if (dead) return v(trText('identitytrial.theTrialOfTheNew')`The trial of the new ISP login stopped.`, trText('identitytrial.pressGoBackNow')`Press Go back now.`, { bad: true, back: true });
    /* Going back registers once more, up to 170 s. */
    const end = minutes(left + 170);
    if (want === 'revert') return v(trText('identitytrial.goingBackToTheIsp')`Going back to the ISP login before.`, trText('identitytrial.theStickFirstEndsThe')`The stick first ends the registration that runs, in ${minutes(left)} at most.`);
    return v(trText('identitytrial.tryingTheNewIspLogin')`Trying the new ISP login.`, trText('identitytrial.theStickRegistersWithThe')`The stick registers with the new ${names}, and the internet is down meanwhile. ${st.light === 'no' ? trText('identitytrial.thereIsNoLightFrom')`There is no light from the OLT: if none comes, the stick goes back by itself in about ${end}.`
        : trText('identitytrial.ifTheOltDoesNot')`If the OLT does not take it, the stick goes back by itself.`}`, { back: true });
  }
  if (st.phase === 'watching') {
    if (dead) return v(trText('identitytrial.theTrialOfTheNew')`The trial of the new ISP login stopped.`, trText('identitytrial.theStickRunsWithIt')`The stick runs with it, and nothing is stored. Press Keep now or Go back now.`, { bad: true, keep: true, back: true });
    if (want === 'keep') return v(trText('identitytrial.storingTheNewIspLogin')`Storing the new ISP login.`, trText('identitytrial.theStickChecksOnceMore')`The stick checks once more that the line is up.`);
    if (want === 'revert') return v(trText('identitytrial.goingBackToTheIsp')`Going back to the ISP login before.`, trText('identitytrial.theInternetDropsWhileThe')`The internet drops while the stick registers.`);
    /* Not "is up": the status does not say when it went down since. */
    return v(trText('identitytrial.theLineCameUpWith')`The line came up with the new ISP login.`, trText('identitytrial.theStickWatchesItFor')`The stick watches it for ${minutes(left)} more and then stores the new ${names}. If the line does not hold, it goes back by itself. A reboot goes back too.`, { keep: true, back: true });
  }
  if (st.phase === 'storing') {
    return dead ? v(trText('identitytrial.theNewIspLoginMay')`The new ISP login may be stored in part.`, trText('identitytrial.pressGoBackNowIf')`Press Go back now. If that does not help, set the login in Config, Line and reboot.`, { bad: true, back: true })
      : v(trText('identitytrial.storingTheNewIspLogin')`Storing the new ISP login.`, '');
  }
  if (st.phase === 'reverting') {
    return dead ? v(trText('identitytrial.theWayBackToThe')`The way back to the ISP login before stopped.`, trText('identitytrial.pressGoBackNow')`Press Go back now.`, { bad: true, back: true })
      : v(trText('identitytrial.goingBackToTheIsp')`Going back to the ISP login before.`, phrase(() => String(trText('identitytrial.theInternetIsDownWhile')`${why(st)} The internet is down while the stick registers.`).trim()));
  }
  if (st.phase === 'revert_failed') {
    return v(trText('identitytrial.theStickCouldNotGo')`The stick could not go back to the stored ISP login.`, trText('identitytrial.itMayStillRunThe')`It may still run the new one. Press Go back now to try again, or reboot.`, { bad: true, back: true });
  }

  const end = { dismiss: true };
  if (st.outcome === 'kept') return v(trText('identitytrial.theNewIspLoginIs')`The new ISP login is stored.`, '', end);
  if (st.outcome === 'reverted') {
    const line = st.revert_result === 'ok' ? trText('identitytrial.theLineCameBackUp')` The line came back up.`
      : st.revert_result === 'no_light' || st.revert_result === 'activated' ? trText('identitytrial.theLineHadNoLight')` The line had no light then, so it stayed down.`
        : trText('identitytrial.theLineDidNotCome')` The line did not come up with the stored one.`;
    return v(trText('identitytrial.theStickWentBackTo')`The stick went back to the stored ISP login.`, phrase(() => String(trText('identitytrial.theNewOneWasNot')`${why(st)} The new one was not stored.${line}`).trim()), end);
  }
  if (st.outcome === 'held') {
    return v(trText('identitytrial.theNewIspLoginWas')`The new ISP login was not tried.`, trText('identitytrial.theOltRefusedTheLast')`The OLT refused the last changes, so the stick holds the next one back. Save it again to try it anyway.`, end);
  }
  if (st.outcome === 'store_failed') {
    return v(trText('identitytrial.theNewIspLoginWorks')`The new ISP login works but could not be stored.`, trText('identitytrial.itRunsUntilTheNext')`It runs until the next reboot. Save it again in Config, Line.`, { ...end, bad: true });
  }
  if (st.outcome === 'store_mixed') {
    return v(trText('identitytrial.onlyAPartOfThe')`Only a part of the new ISP login was stored.`, trText('identitytrial.checkItInConfigLine')`Check it in Config, Line and save it again before a reboot.`, { ...end, bad: true });
  }
  return null;
}

/* One result, for Dismiss: the times are uptimes, and a reboot clears the state. */
const resultId = (st) => [st.started, st.event_uptime, st.outcome].join('.');
function dismissed(st) {
  try { return globalThis.localStorage.getItem(SEEN) === resultId(st); } catch (e) { return false; }
}

/* To the words of the bar: a control that goes away takes the focus with it. */
function focusBar() {
  $('#idtrial-text').tabIndex = -1;
  $('#idtrial-text').focus();
}

function render() {
  let v = T && trialView(T, asked && asked.what);
  if (v && v.dismiss && dismissed(T)) v = null;
  const box = $('#idtrial');
  box.hidden = !v;
  if (!v) return;
  box.className = 'trial' + (v.bad ? ' hot' : '');
  /* Written only when it changed: a live region reads out every write. The time
     left stands in a part that is not live, or it would be read every minute. */
  const words = $('#idtrial-text');
  /* Isolate the same countdown in every language without looking for
     an English word in the translated sentence. */
  const left = Number(T.seconds_left);
  const split = () => {
    const text = String(v.text);
    for (const seconds of [left + 170, left]) {
      const time = String(minutes(seconds));
      const i = text.indexOf(time);
      if (i >= 0) return [text.slice(0, i), time, text.slice(i + time.length)];
    }
    return [text, '', ''];
  };
  const [start, time, end] = split();
  const said = [v.head, start, end].join('|');
  if (words.dataset.said !== said) {
    words.dataset.said = said;
    /* Why a press was refused goes with the words it was about. */
    $('#idtrial-out').textContent = '';
    words.textContent = '';
    words.append(el('strong', null, v.head), textNode(phrase(() => ' ' + split()[0])),
      el('span'), textNode(phrase(() => split()[2])));
    words.childNodes[2].setAttribute('aria-live', 'off');
  }
  if (words.childNodes[2].textContent !== time) setText(words.childNodes[2], phrase(() => split()[1]));
  const at = document.activeElement;
  for (const [id, on] of [['#idtrial-keep', v.keep], ['#idtrial-back', v.back], ['#idtrial-dismiss', v.dismiss]]) {
    $(id).hidden = !on;
    if (!on && at === $(id)) focusBar();
  }
}

/* The status from the stick: into T, null on an image without the trial.
   Throws when the stick did not say. */
async function read() {
  let h;
  try {
    h = await get('/api/identity-trial', { timeout: 45000 });
  } catch (e) {
    /* A confd older than this page: an update puts the web files first. */
    if (/HTTP 404/.test(String(e.message))) h = {}; else throw e;
  }
  if (h.error) throw new Error(h.error);
  const before = T;
  T = h.supported ? h.status : null;
  if (asked && (!T || T.phase !== asked.phase)) asked = null;
  if (before && !steady(before) && T && steady(T)) await ended();
}

/* The trial this page followed is over: the fields show what is stored now. */
async function ended() {
  /* To correct or save again, not to type again. Not after Go back now, nor
     when a login saved elsewhere counts. */
  if (T.outcome !== 'kept' && !['asked', 'store_changed'].includes(T.reason)) {
    for (const [k, v] of tried) if (!EDITS.has(k)) EDITS.set(k, v);
  }
  tried = [];
  try { await readValues(); } catch (e) { /* the page reads them again when it is reloaded */ }
  redraw();
  document.dispatchEvent(new Event('edits-changed'));
}

/* The settings again, maybe while someone types: the focus and the caret go to
   the field drawn in place of the one they were in. */
function redraw() {
  const at = document.activeElement;
  const caret = at && at.setSelectionRange ? [at.selectionStart, at.selectionEnd] : null;
  renderAll();
  const again = at && /^f-/.test(at.id) ? $('#' + at.id) : null;
  if (again && again !== at) {
    again.focus({ preventScroll: true });
    if (caret && again.setSelectionRange) again.setSelectionRange(...caret);
  }
}

/* Reads, draws, and asks again only while a trial runs and the page is seen. */
async function refresh() {
  clearTimeout(timer);
  timer = 0;
  if (!imageAware()) return;
  if (!S.REBOOTING && !S.BUNDLING) {
    try { await read(); } catch (e) { /* the status poll says when the stick does not answer */ }
    render();
  }
  clearTimeout(timer);
  timer = T && running(T) && !document.hidden ? setTimeout(refresh, POLL_MS) : 0;
}

async function post(pairs) {
  const r = await send('/api/identity-trial', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(pairs).toString(),
  });
  const res = await r.json();
  return { ...res, why: res.error || String(res.output || '').replace(/^identity-trial: /gm, '').trim() || trText('identitytrial.theStickGaveNoReason')`the stick gave no reason` };
}

/*
 * The part of a save this trial takes. `pairs` are the [key, value] of the
 * save; answers the ones left to store the usual way: all of them without a
 * login key, or on an image without the trial. `saved` takes a key off the edits,
 * unless something else was typed over it meanwhile. The login is tried on its own.
 * Saved with other changes it stays in the fields, so a trial that goes back
 * never has another change to undo.
 */
async function trySaved(pairs, out, saved) {
  const login = pairs.filter(([k]) => KEYS.includes(k));
  if (!login.length || !imageAware()) return pairs;
  /* The script stores LOID_OLD and LOID_PASSWD_OLD with their key. */
  const rest = pairs.filter(([k]) => !KEYS.includes(k) && !KEYS.includes((settingOf(k) || {}).pair));
  const no = (cls, text) => { out.append(el('div', cls, text)); return rest; };
  /* Asked now: a trial may run from another browser. */
  try { await read(); } catch (e) {
    return no('bad', trText('identitytrial.theIspLoginWasNot')`The ISP login was not saved: the stick did not say whether a trial runs. Try again.`);
  }
  render();
  /* A safe-mode boot has the fibre off, and after these two there is nothing
     left to try but a login stored by hand. */
  if (!T || T.safe_mode_boot === '1' || (!running(T) && ['storing', 'revert_failed'].includes(T.phase))) return pairs;
  if (!steady(T)) {
    refresh();
    return no('bad', trText('identitytrial.theIspLoginWasNotsaved')`The ISP login was not saved: a trial of one is not over. See the bar at the top.`);
  }
  /* In the dark no login can hold, so a trial would only ever go back: a stick
     set up before its fibre is plugged in could not be given one. */
  if (T.light === 'no') {
    out.append(el('div', 'warn', trText('identitytrial.thereIsNoLightFromthe')`There is no light from the OLT, so the ISP login cannot be tried first. Saved without a trial, a wrong one does not go back by itself.`));
    return pairs;
  }
  if (rest.length) return no('warn', trText('identitytrial.theIspLoginIsNot')`The ISP login is not saved yet: it is tried on its own. Press Save again for it.`);

  const names = labels(login.map(([k]) => k));
  /* In the order the stick takes and names them, not the order they were typed in. */
  const keys = KEYS.filter((k) => login.some(([x]) => x === k)).join(',');
  const held = T.outcome === 'held';
  const text = trText('identitytrial.tryTheNewIspLogin')`Try the new ISP login?\n\n${held ? trText('identitytrial.theOltRefusedTheLastchanges')`The OLT refused the last changes. Check the login with your ISP first.\n\n` : ''}The stick registers with the new ${names}. The internet drops meanwhile, typically for under a minute.\n\nIf the line comes up, the stick watches it for 10 minutes and then stores the new login. If not, it goes back by itself: after a few minutes, or about 13 when there is no light. This page shows how it goes.\n\nOMCI changes saved earlier and not applied yet are applied too, and stay.`;
  if (!(await ask(text, { action: trText('identitytrial.tryIt')`Try it`, danger: true, badge: costBadge('internet'),
    badgeText: `${'\u25AE'.repeat(CLASS_RANK.internet)} ${CLASS_LABEL.internet}` }))) return no('warn', trText('identitytrial.notSaved')`Not saved.`);
  let res;
  try {
    res = await post([['action', 'try'], ...(held ? [['confirm', '1']] : []), ...login]);
  } catch (e) { res = { ok: false, lost: true, why: errorText(e) }; }
  if (!res.ok) {
    await refresh();
    /* An answer that did not come in time: the trial may run all the same. A
       refusal is one, also while another browser tries the same keys. */
    const ours = (res.lost || res.error) && T && running(T) && T.keys === keys;
    if (!ours) return no('bad', res.lost ? trText('identitytrial.theStickDidNotSay')`The stick did not say whether it tries the new ISP login (${res.why}). Reload the page to see.`
      : trText('identitytrial.theNewIspLoginWasnot')`The new ISP login was not tried: ${res.why}`);
  }
  tried = login;
  for (const [k] of login) saved(k);
  redraw();
  /* Shown at once; the read that follows says the rest. */
  if (res.ok) T = { phase: 'applying', watcher: '', keys, light: T.light, seconds_left: '620' };
  render();
  /* The save bar goes, and the Save that had the focus with it. */
  if (!document.activeElement || [document.body, $('#save')].includes(document.activeElement)) focusBar();
  await refresh();
  return [];
}

/* Keep now, Go back now: the script takes it and answers, and does it after. */
async function finish(what) {
  const out = $('#idtrial-out');
  out.textContent = '';
  for (const b of ['#idtrial-keep', '#idtrial-back']) $(b).disabled = true;
  const phase = T && T.phase;
  const pressed = $(what === 'keep' ? '#idtrial-keep' : '#idtrial-back');
  try {
    const res = await post([['action', what]]);
    if (res.ok) asked = { what, phase };
    else out.append(el('div', 'bad', phrase(() => (what === 'keep' ? trText('identitytrial.notKept')`Not kept: ` : trText('identitytrial.notGoingBack')`Not going back: `) + res.why)));
  } catch (e) { out.append(el('div', 'bad', errorText(e))); }
  for (const b of ['#idtrial-keep', '#idtrial-back']) $(b).disabled = false;
  /* A button that is off loses the focus. It gets it back, and render() moves
     it on when the button goes. */
  if (!document.activeElement || document.activeElement === document.body) pressed.focus();
  await refresh();
}

function wireIdentityTrial() {
  $('#idtrial-keep').onclick = () => finish('keep');
  $('#idtrial-back').onclick = () => finish('revert');
  $('#idtrial-dismiss').onclick = () => {
    try { globalThis.localStorage.setItem(SEEN, resultId(T)); } catch (e) { /* it shows again on the next load */ }
    $('#idtrial').hidden = true;
  };
  document.addEventListener('visibilitychange', () => { if (!document.hidden && T && running(T)) refresh(); });
}

export { identityTrialActive, identityTrialPhase, trialView, trySaved, wireIdentityTrial, refresh as renderIdentityTrial };
