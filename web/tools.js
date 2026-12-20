/*
 * The two diagnostics that need a device rather than a config file: what the
 * kernel has been complaining about, and whether this stick can reach anything.
 */

import { $, el, get } from './dom.js';
import { S } from './state.js';
import { holdLive } from './status.js';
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
 * (`synced`) the wall time means nothing, and the column shows seconds since
 * boot instead, as dmesg does. The column is in this browser time zone, which
 * is what logread and date on the stick show when POSIX_TZ_STRING names the
 * same zone; the tooltip carries the UTC time and the time since boot. The
 * day shown or left out is the local day, so it follows the same zone as the
 * time. `clock` is the /api/log answer; returns { text, title } for one entry,
 * or null when there is no time.
 */
const p2 = (n) => String(n).padStart(2, '0');
const localDay = (d) => d.getFullYear() + '-' + p2(d.getMonth() + 1) + '-' + p2(d.getDate());
const localHms = (d) => p2(d.getHours()) + ':' + p2(d.getMinutes()) + ':' + p2(d.getSeconds());

function logTime(us, clock) {
  if (us === null || us === undefined || !Number.isFinite(us)) return null;
  const boot = (us / 1e6).toFixed(3) + ' s after boot';
  const up = Number(clock && clock.uptime_us);
  const now = Number(clock && clock.now_us);
  if (!(clock && clock.synced) || !Number.isFinite(up) || !Number.isFinite(now) || up <= 0)
    return { text: (us / 1e6).toFixed(3), title: boot };
  const at = new Date((now - (up - us)) / 1000);
  const day = localDay(at);
  const utc = at.toISOString().slice(0, 19).replace('T', ' ') + ' UTC';
  return { text: (day === localDay(new Date(now / 1000)) ? '' : day + ' ') + localHms(at),
           title: utc + ', ' + boot };
}

/*
 * `text` is the raw buffer, one `<prio>message` per line. With opts.lines (the
 * /dev/kmsg records of /api/log) those are drawn instead, each with its time
 * from logTime(us, opts.clock); a record that holds a newline becomes
 * continuation rows, the way klogctl showed it. Without them -- an older
 * confd, or a stock kernel -- the rows have no time column, as before.
 */
function renderLogLines(text, host, opts = {}) {
  let level = null;
  let hidden = 0;
  const timed = Array.isArray(opts.lines);
  const entries = [];

  if (timed) {
    for (const r of opts.lines) {
      String(r.msg || '').split('\n').forEach((msg, i) => {
        entries.push({ p: i ? null : Number(r.p), us: i ? null : Number(r.us), msg });
      });
    }
  } else {
    for (const raw of String(text || '').split('\n')) {
      const line = raw.replace(/\r$/, '');
      const m = /^<(\d{1,3})>(.*)$/.exec(line);
      entries.push(m ? { p: Number(m[1]), us: null, msg: m[2] } : { p: null, us: null, msg: line });
    }
  }

  for (const e of entries) {
    if (e.p !== null && Number.isFinite(e.p)) level = e.p & 7;
    const body = e.msg;
    /* A bare `<4>` with nothing after it is real -- the kernel emits them --
       and rendering it as an empty row is noise. Take the level from it and
       drop the row. */
    if (!body.trim()) continue;
    if (!opts.heartbeats && HEARTBEAT.test(body)) { hidden++; continue; }

    const cls = level === null ? '' : level <= 3 ? 'bad' : level === 4 ? 'warn' : '';
    const row = el('div', 'logline ' + (timed ? 'timed ' : '') + cls);
    if (timed) {
      const t = logTime(e.us, opts.clock);
      const ts = el('span', 'ts', t ? t.text : '');
      if (t) ts.title = t.title;
      row.append(ts);
    }
    row.append(el('span', 'lvl', level === null ? '' : LEVELS[level]), el('span', 'msg', body));
    host.append(row);
  }
  return { hidden };
}

async function renderLog() {
  const host = $('#log-out');

  /* confd answers nothing else while the bundle is built: keep what is shown
     rather than empty the pane for a read that would only fail. */
  if (S.BUNDLING) return;

  host.textContent = 'Reading…';
  let d;
  try { d = await get('/api/log'); } catch (e) {
    host.textContent = '';
    host.append(el('p', 'callout bad', 'Could not read the log: ' + String(e.message || e)));
    return;
  }
  host.textContent = '';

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
      : 'Times are seconds since boot; they turn into clock times once NTP has set the clock.'));
  host.append(box);
  if (r.hidden) host.append(el('p', 'hint', r.hidden + ' heartbeat line' + (r.hidden === 1 ? '' : 's') + ' hidden.'));
  /* Newest last, like a terminal. Scroll there so a refresh lands on what just
     happened rather than on what happened at boot. */
  box.scrollTop = box.scrollHeight;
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
    const r = await fetch('/api/ping', {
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
 * until it ends (DIAG_BUNDLE_TIMEOUT_MS in src/confd.h, 180 s; 65 s was measured
 * on a stick), so a plain link left the page with no sign of life and the
 * status poll calling a busy stick dead. It is fetched here instead: the button
 * is off, the page says how long it usually takes and counts the seconds, the
 * polls pause (S.BUNDLING, holdLive) and the file is saved when it arrives.
 *
 * There is no progress bar on purpose: confd blocks on the child and reads its
 * output only when it ends, so nothing knows how far the script is, and a bar
 * driven by the clock would be a guess shown as a measurement. The counter and
 * the usual duration are what is known.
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

async function downloadBundle(d = {}) {
  if (S.BUNDLING) return;
  const fetchFn = d.fetchFn || ((...a) => fetch(...a));
  const now = d.now || (() => performance.now());
  const every = d.every || ((f, ms) => setInterval(f, ms));
  const stop = d.stop || ((h) => clearInterval(h));
  const save = d.save || saveBlob;
  const btn = $('#diag-go');
  const out = $('#diag-out');
  const reload = $('#log-reload');
  const t0 = now();
  const secs = () => Math.floor((now() - t0) / 1000);
  const clock = el('span', null, '');
  const paint = () => { clock.textContent = `Building the bundle\u2026 ${secs()} s`; };

  /* Everything after the flag is inside the try, so no exception can leave
     S.BUNDLING set and the polls paused for good. */
  let tick = null;
  let timer = null;
  S.BUNDLING = true;
  try {
    holdLive(true, t0);
    btn.disabled = true;
    reload.disabled = true;
    /* The counter changes every second and is hidden from a screen reader, so
       the live region speaks the explanation once, not every tick. */
    clock.setAttribute('aria-hidden', 'true');
    paint();
    out.textContent = '';
    const box = el('div', 'hint');
    box.setAttribute('role', 'status');
    box.append(clock, el('div', null, 'This usually takes under a minute, longer on a busy stick '
      + '(up to 3 minutes). The page pauses its live updates meanwhile, and the stick answers '
      + 'nothing else until the bundle is done. The download starts by itself.'));
    out.append(box);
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
    out.textContent = '';
    if (blob) {
      save(blob, 'odi-diag.tar.gz');
      out.append(el('div', 'good', `The bundle is ready (${Math.max(1, Math.round(blob.size / 1024))} KB, built in ${took} s). `
        + 'The download has started.'));
      return;
    }
    const f = await bundleFailure(res && !res.ok ? res : null, err);
    out.append(el('div', 'bad', `The bundle could not be made: ${f.why}.`));
    if (f.output) out.append(el('pre', null, f.output));
    if (f.ssh) out.append(el('div', 'hint', BUNDLE_SSH));
  } finally {
    if (tick !== null) stop(tick);
    if (timer !== null) clearTimeout(timer);
    S.BUNDLING = false;
    holdLive(false, now());
    btn.disabled = false;
    reload.disabled = false;
  }
}

let wired = false;

function renderTools() {
  if (!wired) {
    wired = true;
    $('#log-reload').onclick = renderLog;
    $('#log-heartbeat').onchange = renderLog;
    $('#ping-go').onclick = runPing;
    $('#diag-go').onclick = () => downloadBundle().catch((e) => $('#diag-out').append(el('div', 'bad', String(e.message || e))));
    $('#ping-host').onkeydown = (e) => { if (e.key === 'Enter') runPing(); };
  }
  renderLog();
}

export { logTime, renderLogLines, renderTools, downloadBundle, BUNDLE_WAIT_MS, BUNDLE_SSH };
