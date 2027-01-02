/*
 * Simple mode: which of the two modes an address shows, and the Home page.
 *
 * Simple is the start for everyone. The choice is kept in this browser under
 * MODE_KEY; a script in the head of index.html reads it before first paint.
 * An address that names a view of one mode shows that mode and leaves the
 * choice alone; only an empty or unknown address follows the choice.
 *
 * Home makes no request and judges nothing: status.js and updates.js hand it
 * what they worked out for their own views (the same link check, the same
 * meter, the same release check).
 */

import { $, el, reconcile } from './dom.js';

const MODE_KEY = 'odi-mode';
const SIMPLE = ['home', 'settings', 'maintenance'];
const ADVANCED = ['status', 'config', 'omci', 'system'];
/* Where the mode button goes from each section. */
const COUNTERPART = {
  home: 'status', settings: 'config', maintenance: 'system',
  status: 'home', omci: 'home', config: 'settings', system: 'maintenance',
};

/* Held here too, so that the choice works for the page where storage does not. */
let chosen = null;
function chosenMode() {
  if (chosen === null) {
    try { chosen = localStorage.getItem(MODE_KEY); } catch (e) { /* not kept */ }
  }
  return chosen === 'advanced' ? 'advanced' : 'simple';
}
function chooseMode(mode) {
  chosen = mode;
  try { localStorage.setItem(MODE_KEY, mode); } catch (e) { /* not kept */ }
}

/* The address to show for `hash` (no #, old names already replaced). */
function resolveHash(hash) {
  const tab = hash.split('/')[0];
  if (SIMPLE.includes(tab) || ADVANCED.includes(tab)) return hash;
  return chosenMode() === 'advanced' ? 'status' : 'home';
}
const modeOf = (tab) => (SIMPLE.includes(tab) ? 'simple' : 'advanced');

/* Show the mode of a section: style.css does the rest from data-mode. The link
   of the chip bar leads to where the temperature is in that mode. */
function showMode(tab) {
  const mode = modeOf(tab);
  document.documentElement.dataset.mode = mode;
  const simple = mode === 'simple';
  const chip = $('#chip-open');
  chip.setAttribute('href', simple ? '#home' : '#status');
  chip.textContent = simple ? 'Show on Home' : 'Show on Status';
}

/* --- Home ----------------------------------------------------------------- */

/* The headline, the same words as the one of Status. */
function homeHead(cls, head) {
  $('#home-answer').className = 'answer ' + cls;
  const h = $('#home-head');
  if (h.textContent !== head) h.textContent = head;
  /* Settings says under its answer whether the line is back after a save. */
  $('#simple-line').textContent = 'Connection now: ' + head;
}

const LINKS = {
  'settings/line': 'Line settings',
  'settings/vlan': 'VLAN setting',
  'config/identity': 'Old router details',
  'config/line/GPON_KEEP_DISABLE': 'Setting that keeps it off (Advanced)',
  'system/logs': 'Diagnostics file',
};

/* The one line under the headline, and where to act on it. */
function homeLine(text, links = []) {
  const p = $('#home-do');
  if (p.textContent !== text) p.textContent = text;
  const box = $('#home-links');
  /* What the check finds in Config is on the Settings page, but for a setting
     that the line itself says is in Advanced, and for a link that names one key,
     which Settings does not have. */
  const simple = (k) => (k === 'config/vlan' ? 'settings/vlan' : 'settings/line');
  const to = [...new Set(links.map((k) => (k.startsWith('config/') && !/[A-Z]/.test(k) && !text.includes('Advanced') ? simple(k) : k)))];
  box.hidden = !to.length;
  reconcile(box, ...to.map((k) => {
    const a = el('a', null, LINKS[k]);
    a.setAttribute('href', '#' + k);
    a.dataset.k = k;   /* reconcile() keeps a node of the same data-k only */
    return a;
  }));
}

/* A finding of linkCheck(): `plain` is its line for Home, where the words of
   Status are not plain enough. */
function homeFinding({ cls, what, todo, links, plain }) {
  /* On a line that works, what it means comes before what to try. */
  const line = plain || (cls === 'good' ? [what, todo].filter(Boolean).join(' ') || 'Nothing to do.' : todo || what);
  homeLine(line, links);
  $('#home-help').hidden = cls !== 'bad';
}

/* routerSay(): '' for nothing known. up: whether services are set up, null
   while the stick does not answer. */
function homeRouter(text, up) {
  const p = $('#home-router');
  let say = text ? text[0].toUpperCase() + text.slice(1)
    : up === null ? 'Not known while the stick does not answer.'
      : up ? 'Not known. Your ISP can tell you which VLAN to use.'
        : 'Shown once the connection is set up.';
  /* Several VLANs make a long text: the instruction first, the rest under More. */
  let rest = '';
  const cut = text ? say.indexOf('. ') : -1;
  if (cut > 0) {
    rest = say.slice(cut + 2);
    say = say.slice(0, cut + 1);
    /* The instruction alone would be wrong for a VLAN with its own case. */
    if (say.startsWith('Set') && rest.includes('If your ISP')) say += ' Some VLANs are an exception, listed under More.';
  }
  if (p.textContent !== say) p.textContent = say;
  $('#home-router-more').hidden = !rest;
  const r = $('#home-router-rest');
  if (r.textContent !== rest) r.textContent = rest;
}

/* The alarms of the alarm lines diag prints, in either spelling, in plain
   words. Lost light (LOS, LOF) has its own note. Signal fail is the worse form
   of signal degrade, so it is said alone. */
const ALARMS = {
  SF: 'The fibre line has many errors. Clean the connectors and check the fibre; if it goes on, ask your ISP to check the line.',
  SD: 'The fibre line has more errors than it should. Clean the connectors and check the fibre.',
  TF: 'The transmitter reports a fault. Restart the stick; if it comes back, the stick may need replacing.',
};
function homeAlarms(asserted) {
  const codes = asserted.map((l) => { const m = /\bAlarm\s+(\w+)|(\w+)\s+Alarm\b/.exec(l); return m && (m[1] || m[2]); })
    .filter((c) => c && c !== 'LOS' && c !== 'LOF' && !(c === 'SD' && asserted.some((l) => /\bSF\b/.test(l))));
  const text = codes.map((c) => ALARMS[c] || `The stick raises an alarm (${c}). Advanced, Status shows it.`).join(' ');
  const p = $('#home-alarms');
  p.hidden = !text;
  if (p.textContent !== text) p.textContent = text;
}

const UNSAID = 'Not reported by this firmware';
function row(id, text, cls) {
  const dd = $(id);
  dd.textContent = text;
  dd.className = cls || '';
}

/* One status poll: tx [text, class], chip [text, class] or null, up text or
   null, lost the note about a lost signal or ''. */
function homeStick({ tx, chip, up, lost }) {
  row('#home-tx', ...tx);
  row('#home-temp', ...(chip || [UNSAID]));
  row('#home-up', ...(up === null ? [UNSAID] : [up, 'num']));
  const los = $('#home-los');
  los.hidden = !lost;
  los.textContent = lost;
}

const homeFirmware = (running) => row('#home-fw', running || UNSAID);

/* The release check of updates.js: off by the switch, compared at all (a local
   build is not), and the newest offered tag. */
/* Said on Home and on the System page. */
function homeNews(news) {
  sayNews('#home-new', news);
  sayNews('#system-new', news);
}

function sayNews(id, { on, release, tag }) {
  const dd = $(id);
  if (on && release && tag) {
    const a = el('a', null, tag + ' is available');
    a.setAttribute('href', '#system/firmware');
    dd.textContent = '';
    dd.append(a);
    return;
  }
  dd.textContent = !on ? 'Not checked: looking for new versions is off'
    : !release ? 'Not checked for this build' : 'None known';
}

export {
  MODE_KEY, SIMPLE, ADVANCED, COUNTERPART, chosenMode, chooseMode, resolveHash, modeOf, showMode,
  homeHead, homeLine, homeFinding, homeRouter, homeAlarms, homeStick, homeFirmware, homeNews,
};
