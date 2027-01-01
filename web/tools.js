/*
 * The two diagnostics that need a device rather than a config file: what the
 * kernel has been complaining about, and whether this stick can reach anything.
 * And System, Help: where to read and where to report.
 */

import { $, el, get, send } from './dom.js';
import { S } from './state.js';
import { holdLive, lastCheck } from './status.js';
import { pingProblem } from './validate.js';

/*
 * Kernel messages carry a priority in angle brackets. The kernel writes a
 * bare level, <4>; a userland line written to /dev/kmsg carries its syslog
 * facility too, <12> being user.warning, so the level is the low three bits
 * and the prefix is never shown. The RT_ERR_ switch errors arrive as bare
 * continuation lines under a <4> header, which is why a line with no prefix
 * inherits the last one seen.
 */
const LEVELS = ['emerg', 'alert', 'crit', 'err', 'warn', 'notice', 'info', 'debug'];

/* The two liveness lines, the watchdog every ten minutes and the boot script
   every 30 s while the breadcrumbs development aid is on, hide the lines that
   say something. Hidden by default, counted, one tick away. */
const HEARTBEAT = /^(rcS|odi_wdt): alive\b/;

/*
 * When each entry happened. /dev/kmsg gives every record its microseconds
 * since boot (`us`), and the answer carries the stick's two clocks read
 * together, so a record is dated now - (uptime - us): right even for a line
 * logged before NTP stepped the clock off 1970. Until ntpd has set the clock
 * (`synced`) the wall time of the stick means nothing, and `here_us`, the
 * clock of this browser read when the answer arrived, stands in for it: the
 * times are then only as right as that computer. With neither, the column shows
 * seconds since boot, as dmesg does. The column is in this browser time zone, which
 * is what logread and date on the stick show when POSIX_TZ_STRING names the
 * same zone; the tooltip carries the UTC time and the time since boot. The
 * day shown or left out is the local day, so it follows the same zone as the
 * time. `clock` is the /api/log answer plus here_us; returns { text, title } for one entry,
 * or null when there is no time.
 */
const p2 = (n) => String(n).padStart(2, '0');
const localDay = (d) => d.getFullYear() + '-' + p2(d.getMonth() + 1) + '-' + p2(d.getDate());
const localHms = (d) => p2(d.getHours()) + ':' + p2(d.getMinutes()) + ':' + p2(d.getSeconds());

function logTime(us, clock) {
  if (us === null || us === undefined || !Number.isFinite(us)) return null;
  const boot = (us / 1e6).toFixed(3) + ' s after boot';
  const up = Number(clock && clock.uptime_us);
  const synced = !!(clock && clock.synced);
  const now = Number(clock && (synced ? clock.now_us : clock.here_us));
  if (!Number.isFinite(up) || !Number.isFinite(now) || up <= 0)
    return { text: (us / 1e6).toFixed(3), title: boot };
  const at = new Date((now - (up - us)) / 1000);
  const day = localDay(at);
  const utc = at.toISOString().slice(0, 19).replace('T', ' ') + ' UTC';
  return { text: (day === localDay(new Date(now / 1000)) ? '' : day + ' ') + localHms(at),
           title: utc + (synced ? '' : ' by the clock of this computer') + ', ' + boot };
}

/*
 * `text` is the raw buffer, one `<prio>message` per line. With opts.lines (the
 * /dev/kmsg records of /api/log) those are drawn instead, each with its time
 * from logTime(us, opts.clock); a record that holds a newline becomes
 * continuation rows, the way klogctl showed it. Without them -- an older
 * confd, or a stock kernel -- the rows have no time column, as before.
 *
 * For the search box the answer also has `rows`, one {node, record, text} per
 * row drawn, and `beats`, the text of each heartbeat left out. `text` is what
 * the row shows (time, level, message) in lower case. Rows with one `record`
 * number are a line and its continuation rows.
 */
function renderLogLines(text, host, opts = {}) {
  let level = null;
  let record = 0;
  const rows = [];
  const beats = [];
  const timed = Array.isArray(opts.lines);
  const entries = [];

  if (timed) {
    for (const r of opts.lines) {
      String(r.msg || '').split('\n').forEach((msg, i) => {
        entries.push({ head: !i, p: i ? null : Number(r.p), us: i ? null : Number(r.us), msg });
      });
    }
  } else {
    for (const raw of String(text || '').split('\n')) {
      const line = raw.replace(/\r$/, '');
      const m = /^<(\d{1,3})>(.*)$/.exec(line);
      entries.push(m ? { head: true, p: Number(m[1]), us: null, msg: m[2] }
                     : { head: false, p: null, us: null, msg: line });
    }
  }

  for (const e of entries) {
    if (e.head) record++;
    if (e.p !== null && Number.isFinite(e.p)) level = e.p & 7;
    const body = e.msg;
    /* A bare `<4>` with nothing after it is real -- the kernel emits them --
       and rendering it as an empty row is noise. Take the level from it and
       drop the row. */
    if (!body.trim()) continue;
    const time = timed ? logTime(e.us, opts.clock) : null;
    const lvl = level === null ? '' : LEVELS[level];
    const text = [time ? time.text : '', lvl, body].filter(Boolean).join(' ').toLowerCase();
    if (!opts.heartbeats && HEARTBEAT.test(body)) { beats.push(text); continue; }

    const cls = level === null ? '' : level <= 3 ? 'bad' : level === 4 ? 'warn' : '';
    const row = el('div', 'logline ' + (timed ? 'timed ' : '') + cls);
    if (timed) {
      const ts = el('span', 'ts', time ? time.text : '');
      if (time) ts.title = time.title;
      row.append(ts);
    }
    row.append(el('span', 'lvl', lvl), el('span', 'msg', body));
    host.append(row);
    rows.push({ node: row, record, text });
  }
  return { hidden: beats.length, rows, beats };
}

/*
 * The search box of the log. It only hides rows already drawn, so typing asks
 * the stick for nothing, and hidden rows are left out of a copy. A match in any
 * row of a record shows the whole record. Plain text, case ignored.
 *
 * `shown` is the log on screen, or null when there is none. The count is drawn
 * at once; a screen reader is told (#log-said) only after a pause in typing.
 */
const SAY_AFTER_MS = 800;
let shown = null;
let sayTimer = null;

const plural = (n, word) => n + ' ' + word + (n === 1 ? '' : 's');

function say(text) {
  clearTimeout(sayTimer);
  if (!text) { $('#log-said').textContent = ''; return; }
  sayTimer = setTimeout(() => { $('#log-said').textContent = text; }, SAY_AFTER_MS);
}

function applyLogFilter() {
  const typed = String($('#log-filter').value || '').trim();
  const wanted = typed.toLowerCase();
  const count = $('#log-count');
  let text = '';

  if (shown) {
    const { box, rows, beats } = shown;
    const has = (s) => s.includes(wanted);
    const records = new Set(wanted ? rows.filter((r) => has(r.text)).map((r) => r.record) : []);
    let n = 0;
    for (const r of rows) {
      const hide = !!wanted && !records.has(r.record);
      if (r.node.hidden !== hide) r.node.hidden = hide;
      if (!hide) n++;
    }
    box.hidden = !!wanted && !n;
    if (wanted && n) {
      text = `${n} of ${plural(rows.length, 'line')}`;
    } else if (wanted) {
      const b = beats.filter(has).length;
      text = `No log line contains \u201c${typed}\u201d.`;
      if (b) text = `No log line shown contains \u201c${typed}\u201d. ` + plural(b, 'hidden heartbeat line')
        + (b === 1 ? ' does: tick Show heartbeats to see it.' : ' do: tick Show heartbeats to see them.');
    }
    box.scrollTop = box.scrollHeight;
  }
  count.textContent = text;
  count.hidden = !text;
  say(text);
}

/* The log on screen is going away: nothing left to count. */
function forgetLog() {
  shown = null;
  $('#log-count').hidden = true;
  say('');
}

async function renderLog() {
  const host = $('#log-out');

  /* confd answers nothing else while the bundle is built: keep what is shown
     rather than empty the pane for a read that would only fail. */
  if (S.BUNDLING) return;

  host.textContent = 'Reading…';
  forgetLog();
  let d;
  try { d = await get('/api/log'); d.here_us = Date.now() * 1000; } catch (e) {
    forgetLog();
    host.textContent = '';
    host.append(el('p', 'callout bad', 'Could not read the log: ' + String(e.message || e)));
    return;
  }
  host.textContent = '';
  /* A second read may have drawn a log while this one was waiting. */
  forgetLog();

  if (d.error) { host.append(el('p', 'callout bad', d.error)); return; }
  if (!String(d.raw || '').trim()) {
    host.append(el('p', 'hint', 'The ring buffer is empty.'));
    return;
  }
  if (d.truncated)
    host.append(el('p', 'hint', 'Only the newest part of the buffer fits here; the oldest lines were dropped.'));

  const box = el('div', 'log');
  box.tabIndex = 0;
  box.setAttribute('aria-label', 'Kernel log');
  const r = renderLogLines(d.raw, box, { heartbeats: $('#log-heartbeat').checked, lines: d.lines, clock: d });
  if (Array.isArray(d.lines))
    host.append(el('p', 'hint', d.synced ? 'Times are in this browser time zone, which can differ from logread and date on the stick '
      + 'when its POSIX_TZ_STRING names another zone; hover one for UTC and the time since boot.'
      : 'The stick has not set its clock from NTP, so these times come from the clock of this computer, '
      + 'in its time zone. Hover one for the time since boot. The diagnostics bundle and syslog are not changed.'));
  host.append(box);
  if (r.hidden) host.append(el('p', 'hint', r.hidden + ' heartbeat line' + (r.hidden === 1 ? '' : 's') + ' hidden.'));
  /* Newest last, like a terminal. Scroll there so a refresh lands on what just
     happened rather than on what happened at boot. */
  box.scrollTop = box.scrollHeight;
  shown = { box, rows: r.rows, beats: r.beats };
  applyLogFilter();
}

async function runPing() {
  const out = $('#ping-out');
  const btn = $('#ping-go');
  const host = $('#ping-host').value.trim();

  out.textContent = '';
  if (!host) return;
  /* Three packets at one a second, and the daemon serves nothing else while
     they go: a name or a malformed address is refused before it costs that. */
  const bad = pingProblem(host);
  if (bad) { out.append(el('div', 'bad', bad)); return; }
  btn.disabled = true;
  out.append(el('div', 'hint', `Pinging ${host}\u2026`));
  try {
    const r = await send('/api/ping', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ host }).toString(),
    });
    const j = await r.json();
    if (j.output) out.append(el('pre', null, j.output.trim()));
    /* An error from the daemon and a silent host are different findings: one
       sends you to the image, the other to the network. */
    if (j.error) out.append(el('div', 'bad', j.error));
    else if (!j.ok) out.append(el('div', 'bad', 'No reply.'));
  } catch (e) {
    out.append(el('div', 'bad', String(e.message || e)));
  } finally {
    btn.disabled = false;
  }
}

/*
 * The diagnostics bundle. confd runs the image script and answers nothing else
 * until it ends (DIAG_BUNDLE_TIMEOUT_MS in src/confd.h, 180 s, then 8 s to clean up; 65 s was measured
 * on a stick), so a plain link left the page with no sign of life and the
 * status poll calling a busy stick dead. It is fetched here instead: the button
 * is off and a modal dialog (#diag-dialog, the pattern of the reboot dialog)
 * says what is happening, how long it usually takes and counts the seconds, the
 * polls pause (S.BUNDLING, holdLive) and the file is saved when it arrives. The
 * dialog cannot be dismissed while it builds, since nothing else works then; it
 * ends with the result (a good bundle closes it after a few seconds) and the
 * focus goes back to the button.
 *
 * There is no progress bar on purpose: confd blocks on the child and reads its
 * output only when it ends, so nothing knows how far the script is, and a bar
 * driven by the clock would be a guess shown as a measurement. The counter and
 * the usual duration are what is known, so the bar in the dialog only shows
 * that something is running.
 *
 * BUNDLE_WAIT_MS must stay above the confd bound (scripts/web-check.mjs reads
 * both), or the page would give up on a bundle confd is still going to deliver.
 */
const BUNDLE_WAIT_MS = 200000;
const BUNDLE_SSH = 'To get it another way, log in over ssh, run /etc/scripts/diag-bundle.sh '
  + 'and copy /tmp/odi-diag.tar.gz to your computer.';

function saveBlob(blob, name) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 30000);
}

/* Why the stick did not hand over a bundle: what its answer says, else the
   transport failure. `res` is the fetch response, or null when there was none. */
async function bundleFailure(res, err) {
  if (!res) {
    return { why: err && err.name === 'AbortError'
      ? `the stick did not answer in ${BUNDLE_WAIT_MS / 1000} s`
      : 'the stick did not answer (' + String((err && err.message) || err) + ')', output: '', ssh: true };
  }
  let j = {};
  try { j = await res.json(); } catch (e) { /* not JSON */ }
  const why = j.error || 'HTTP ' + res.status;
  /* 501: this image has no script, so the ssh route has nothing to run either. */
  return { why, output: String(j.output || '').trim().slice(-600), ssh: res.status !== 501 };
}

/*
 * Every link of System, Help, as name, line under it and address. Only links:
 * the page asks GitHub for nothing. web-check.mjs holds each docs/ path to a
 * checkout of odi-oss when ODI_OSS names one.
 */
const REPO = 'https://github.com/AndreZiviani/odi-oss';
const guide = (name) => `${REPO}/blob/main/docs/guide/${name}.md`;
/* What the bundle holds and masks: the page text says it in short, this is the long form. */
const BUNDLE_DOC = REPO + '/blob/main/docs/DIAGNOSTICS.md';
const HELP_READ = [
  ['Getting started', 'How do I get from a new stick to working internet?', guide('getting-started')],
  ['VLANs', 'Which VLAN setting does my line need?', guide('vlans')],
  ['Settings, explained', 'What does a setting do, and which ones can I leave alone?', guide('settings')],
  ['When something does not work', 'No light, not registered, no internet or drops: what now?', guide('troubleshooting')],
  ['Updating and going back', 'How do I update, and how do I get the old release back?', guide('updating')],
  ['Reach the stick from your network', 'How do I open this page from my home network?', guide('router')],
  ['Monitoring without Prometheus', 'How do I keep an eye on the stick?', guide('monitoring')],
  ['Provider notes from users', 'What worked for other people with my provider?', guide('providers')],
  ['Glossary', 'What do OLT, O5 or OMCI mean?', guide('glossary')],
  ['The diagnostics bundle', 'What is in the file I attach to a report, and what is hidden?', BUNDLE_DOC],
];
const HELP_ASK = [
  ['Report a bug', 'Something does not work. The form opens with what this page knows filled in.', REPO + '/issues/new?template=bug.yml'],
  ['Ask a question', 'How do I do something, or is this expected?', REPO + '/discussions/new?category=q-a'],
  ['Suggest a feature', 'Something you would like the stick to do.', REPO + '/discussions/new?category=ideas'],
];
const BUNDLE_FILE = 'odi-diag.tar.gz';
/* How long the dialog stays after a good bundle, unless it is closed first. */
const BUNDLE_CLOSE_MS = 8000;

/* The note under every state of the dialog: what is masked, and where it is written down. */
function maskNote() {
  const a = el('a', null, 'What the bundle holds and what is masked');
  a.href = BUNDLE_DOC;
  a.target = '_blank';
  a.rel = 'noopener';
  return a;
}

/*
 * The bug form of odi-oss, filled in with what this page knows and nothing that
 * names the owner, the line or the stick: the versions, the state and the link
 * check in the words of its finding. Its evidence is left out, as it can have
 * the ids the OLT gave this ONU. A version is cut to its release name or
 * build date, as a local build can be called anything. The ISP is for the user
 * to write.
 */
const REPORT_FORM = REPO + '/issues/new';
const STAGE_WORDS = { ok: 'ok', fail: 'failed', wait: 'waiting', unknown: 'not known' };

function versionName(v) {
  const m = /^(v\d+\.\d+\.\d+(-(beta|rc)\.\d+)?|odi-oss-\d{6})(?!\d)/.exec(v || '');
  if (!m) return v ? 'own build' : '';
  return m[0] === v ? v : m[0] + ' (own build)';
}

function reportUrl(build, check) {
  const image = versionName(build.image);
  const ui = versionName(build.confd);
  const facts = [];
  if (ui) facts.push('Web UI: ' + ui);
  if (check) {
    if (check.state) facts.push('ONU state: ' + check.state);
    facts.push('Link check: ' + check.stages.map((s) => s.name + ' ' + STAGE_WORDS[s.status]).join(', '));
    facts.push('Finding: ' + check.finding.head + '. ' + check.finding.what);
  }
  const q = new URLSearchParams({ template: 'bug.yml' });
  if (image) q.set('version', image);
  if (facts.length) q.set('what', '\n\nFrom the web page of the stick:\n- ' + facts.join('\n- '));
  return REPORT_FORM + '?' + q;
}

/* rel: GitHub is not told the address of the stick, and gets no handle on this page. */
function reportNote(onfocus) {
  const p = el('p', 'help', 'To report a problem: ');
  const a = el('a', null, 'Open a bug report on GitHub');
  a.href = reportUrl((S.FW || {}).build || {}, lastCheck());
  a.target = '_blank';
  a.rel = 'noreferrer noopener';
  a.onfocus = onfocus;
  p.append(a, `. The form opens with the firmware version, the state and the link check filled in. `
    + `Nothing is posted until you send it there, so read it first. Drag ${BUNDLE_FILE} into it yourself.`);
  return p;
}

async function downloadBundle(d = {}) {
  if (S.BUNDLING) return;
  const fetchFn = d.fetchFn || ((...a) => fetch(...a));
  const now = d.now || (() => performance.now());
  const every = d.every || ((f, ms) => setInterval(f, ms));
  const stop = d.stop || ((h) => clearInterval(h));
  const save = d.save || saveBlob;
  const later = d.later || ((f, ms) => setTimeout(f, ms));
  const unlater = d.unlater || ((h) => clearTimeout(h));
  /* The button that asked, and the place for the answer: System, Help has
     its own of both. */
  const btn = d.btn || $('#diag-go');
  const out = d.out || $('#diag-out');
  const reload = $('#log-reload');
  const dlg = $('#diag-dialog');
  const title = $('#diag-title');
  const bar = $('#diag-bar');
  const clock = $('#diag-clock');
  const body = $('#diag-body');
  const mask = $('#diag-mask');
  const close = $('#diag-close');
  /* The row is a bordered box: hidden with its button, as the reboot dialog does, or it shows empty. */
  const acts = $('#diag-acts');
  const modal = typeof dlg.showModal === 'function';
  const t0 = now();
  const secs = () => Math.floor((now() - t0) / 1000);
  const paint = () => { clock.textContent = `Elapsed: ${secs()} s`; };

  /* Not dismissible while it builds: the page behind is paused and the stick
     answers nothing else, so hiding the window would only leave a dead page
     with a button. Escape is refused, and a close that gets through anyway
     (a second Escape, in some browsers) reopens it. After the answer it is an
     ordinary dialog: Escape, Close, or the timer after a good bundle. */
  let building = true;
  let closer = null;
  const finish = () => {
    if (building) { if (modal && !dlg.open) dlg.showModal(); return; }
    if (closer !== null) { unlater(closer); closer = null; }
    dlg.oncancel = dlg.onclose = close.onclick = null;
    btn.focus();
  };
  const hide = () => {
    if (modal) { if (dlg.open) dlg.close(); } else dlg.hidden = true;
    finish();
  };

  /* Everything after the flag is inside the try, so no exception can leave
     S.BUNDLING set, the polls paused or the page behind an open dialog. */
  let tick = null;
  let timer = null;
  let settled = false;
  S.BUNDLING = true;
  try {
    holdLive(true, t0);
    btn.disabled = true;
    reload.disabled = true;
    out.textContent = '';
    title.textContent = 'Building the diagnostics bundle';
    bar.hidden = false;
    clock.hidden = false;
    close.hidden = true;
    if (acts) acts.hidden = true;
    paint();
    body.textContent = '';
    /* The counter changes every second and is hidden from a screen reader, so
       the live region speaks the explanation once, not every tick. */
    body.append(
      el('p', null, 'It is collecting the logs, the line and OMCI state, and the settings with passwords removed.'),
      el('p', null, 'This usually takes under a minute, and up to about 3 minutes on a busy stick.'),
      el('p', null, 'The page pauses its live updates meanwhile, and the stick does not answer other requests. '
        + 'When the bundle is ready the file is saved by itself, and this window shows the result.'));
    mask.textContent = 'The serial number, the MACs and the LOID are masked and every '
      + 'password is removed, so the file can go in a public issue. ';
    const link = maskNote();
    mask.append(link);
    dlg.oncancel = (e) => { if (building) e.preventDefault(); };
    dlg.onclose = finish;
    close.onclick = hide;
    if (modal) { if (!dlg.open) dlg.showModal(); } else dlg.hidden = false;
    title.focus();
    tick = every(paint, 1000);
    const ctl = new AbortController();
    timer = setTimeout(() => ctl.abort(), BUNDLE_WAIT_MS);
    let res = null;
    let err = null;
    try { res = await fetchFn('/api/diag', { cache: 'no-store', signal: ctl.signal }); } catch (e) { err = e; }
    let blob = null;
    if (res && res.ok) {
      try { blob = await res.blob(); } catch (e) { err = e; }
      if (blob && !blob.size) { blob = null; err = new Error('the bundle came back empty'); }
    }
    const took = secs();
    /* The same words go in the dialog and on the page, which keeps the answer
       once the dialog is closed. */
    let head;
    let nodes;
    if (blob) {
      save(blob, BUNDLE_FILE);
      head = 'The diagnostics bundle is ready';
      nodes = (atLink) => [el('div', 'good', `The bundle is ready (${Math.max(1, Math.round(blob.size / 1024))} KB, built in ${took} s). `
        + `The download has started: look for ${BUNDLE_FILE} in your downloads folder.`), reportNote(atLink)];
    } else {
      const f = await bundleFailure(res && !res.ok ? res : null, err);
      head = 'The bundle could not be made';
      nodes = () => {
        const n = [el('div', 'bad', `The bundle could not be made: ${f.why}.`)];
        if (f.output) n.push(el('pre', null, f.output));
        if (f.ssh) n.push(el('div', 'hint', BUNDLE_SSH));
        return n;
      };
    }
    building = false;
    title.textContent = head;
    bar.hidden = true;
    clock.hidden = true;
    body.textContent = '';
    const stay = () => { if (closer !== null) { unlater(closer); closer = null; } };
    body.append(...nodes(stay));
    out.textContent = '';
    out.append(...nodes());
    close.hidden = false;
    if (acts) acts.hidden = false;
    close.focus();
    settled = true;
    if (blob) {
      closer = later(hide, BUNDLE_CLOSE_MS);
      /* Someone at one of the links is not interrupted. */
      link.onfocus = stay;
    }
  } finally {
    building = false;
    if (tick !== null) stop(tick);
    if (timer !== null) clearTimeout(timer);
    S.BUNDLING = false;
    holdLive(false, now());
    btn.disabled = false;
    reload.disabled = false;
    if (!settled) hide();
  }
}

/* A link of System, Help. The address of the stick is not told to GitHub. */
function helpLink([name, line, url]) {
  const li = el('li');
  const a = el('a', null, name);
  a.href = url;
  a.target = '_blank';
  a.rel = 'noreferrer noopener';
  li.append(a, el('span', 'help', line));
  return li;
}

let helpDrawn = false;

function renderHelp() {
  if (helpDrawn) return;
  helpDrawn = true;
  $('#help-read').append(...HELP_READ.map(helpLink));
  const ask = HELP_ASK.map(helpLink);
  $('#help-ask').append(...ask);
  /* Filled when reached for: the versions and the state can arrive after the
     view is drawn, as when the page opens on it. */
  const bug = ask[0].children[0];
  bug.onpointerdown = bug.onfocus = () => { bug.href = reportUrl((S.FW || {}).build || {}, lastCheck()); };
  const btn = $('#help-diag');
  const out = $('#help-out');
  btn.onclick = () => downloadBundle({ btn, out }).catch((e) => out.append(el('div', 'bad', String(e.message || e))));
}

let wired = false;

function renderTools() {
  if (!wired) {
    wired = true;
    $('#log-reload').onclick = renderLog;
    $('#log-heartbeat').onchange = renderLog;
    $('#log-filter').oninput = applyLogFilter;
    /* Chrome and Safari clear a search box on Escape by themselves; not every
       browser does. */
    $('#log-filter').onkeydown = (e) => {
      if (e.key !== 'Escape' || !e.target.value) return;
      e.preventDefault();
      e.target.value = '';
      applyLogFilter();
    };
    $('#ping-go').onclick = runPing;
    $('#diag-go').onclick = () => downloadBundle().catch((e) => $('#diag-out').append(el('div', 'bad', String(e.message || e))));
    $('#ping-host').onkeydown = (e) => { if (e.key === 'Enter') runPing(); };
  }
  renderLog();
}

export { renderHelp, HELP_READ, HELP_ASK, reportUrl, logTime, renderLogLines, renderTools, downloadBundle, BUNDLE_WAIT_MS, BUNDLE_SSH, BUNDLE_DOC, BUNDLE_FILE, BUNDLE_CLOSE_MS };
