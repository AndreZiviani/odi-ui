/*
 * Watch live: the receive level once a second, for somebody who cleans or moves
 * a connector. /api/light is one short diag run. The readings are in W of this
 * page and nowhere else: nothing is stored in the browser or on the stick, and
 * a reload or the next start drops them.
 *
 * It all stands beside #rx, not in it, because each status poll rebuilds that.
 * A reading is a number in dBm, null for no light, undefined for no answer.
 */
import { textNode, trText, setText, setAttr } from './i18n.js';
import { $, el, get } from './dom.js';
import { S } from './state.js';
import { OPTICS, tight, signed, liveRx } from './status.js';

const ASK_MS = 1000;
const WAIT_MS = 3000;      /* short, so the line goes on soon after an outage */
const JOIN_MS = 6000;      /* readings further apart are not joined */
const SPAN_MS = 120000;
const MAX_MS = 600000;
const MISSES = 3;          /* in a row before the page says so; it goes on asking */

let W = null;      /* the watch on screen, running or frozen */
let OUT = false;   /* a request is out, also one of a watch that has ended */
let back = () => {};

/* All ones is 8.2 dBm: a sensor that did not answer, not light. */
function reading(j) {
  const m = /:\s*(-?\d+\.\d+|-inf)/.exec((j && j.raw) || '');
  if (!m || Number(m[1]) > 8) return undefined;
  return m[1] === '-inf' ? null : Number(m[1]);
}

const trim = (seen, now) => seen.filter((s) => s.at >= now - SPAN_MS);

/* Whole dB around the readings, 4 dB at least, so noise stays small. The range before (`was`) stays
   while it holds them and is not far too wide, so the line does not jump. */
function axis(vals, was) {
  if (!vals.length) return was;
  const min = Math.min(...vals), max = Math.max(...vals);
  if (was && min - 0.2 >= was[0] && max + 0.2 <= was[1] && was[1] - was[0] <= 2 * Math.max(4, max - min) + 2) return was;
  let lo = Math.floor(min - 0.3), hi = Math.ceil(max + 0.3);
  while (hi - lo < 4) if (hi - max < min - lo) hi++; else lo--;
  return [lo, hi];
}

const dbm = (v) => signed(v, 2) + ' dBm';

/* Above the window more light is not better, so there it is only stronger. */
function sentence(v, base, best) {
  const hot = best > OPTICS.rx.winHi;
  const top = best === null ? '' : trText('light.soFar')` ${hot ? trText('light.strongest')`Strongest` : trText('light.best')`Best`} so far ${dbm(best)}.`;
  if (v === undefined) return trText('light.noAnswer')`No answer.${top}`;
  if (v === null) return trText('light.noLight')`No light.${top}`;
  if (base === null) return trText('light.thereIsLightNowAnd')`There is light now, and there was none when you started.${top}`;
  const d = Math.round((v - base) * 100) / 100;
  if (Math.abs(d) < 0.1) return trText('light.noChangeSinceYouStarted')`No change since you started.${top}`;
  const word = d > 0 ? (hot ? trText('light.stronger')`stronger` : trText('light.better')`better`) : (hot ? trText('light.weaker')`weaker` : trText('light.worse')`worse`);
  return trText('light.dbThanWhenYouStarted')`${Math.abs(d).toFixed(1)} dB ${word} than when you started.${top}`;
}

/* The line as an SVG path in percent of the box, broken at every gap. */
function path(seen, end, [lo, hi]) {
  let d = '', up = true, at = 0;
  for (const s of seen) {
    if (typeof s.v !== 'number') { up = true; continue; }
    up = up || s.at - at > JOIN_MS;
    at = s.at;
    d += `${up ? 'M' : 'L'}${across(s.at, end)} ${down(s.v, lo, hi)}${up ? 'h.01' : ''}`;
    up = false;
  }
  return d;
}
/* The zones of the meter above, from the bottom up: red outside the window,
   yellow near an edge, green in the middle, with the same fades. */
function bands([lo, hi]) {
  const { winLo, winHi } = OPTICS.rx, t = tight(OPTICS.rx), f = (winHi - winLo) * 0.04;
  const at = (v) => +((v - lo) / (hi - lo) * 100).toFixed(1) + '%';
  return `linear-gradient(to top, var(--lt-out) ${at(winLo)}, var(--lt-edge) ${at(winLo)} ${at(winLo + t - f)}, var(--lt-mid) ${at(winLo + t + f)} ${at(winHi - t - f)}, var(--lt-edge) ${at(winHi - t + f)} ${at(winHi)}, var(--lt-out) ${at(winHi)})`;
}
const across = (at, end) => +(100 - (end - at) / SPAN_MS * 100).toFixed(2);
const down = (v, lo, hi) => +((hi - v) / (hi - lo) * 100).toFixed(2);

function draw() {
  const { seen, on } = W;
  const end = seen.length ? seen[seen.length - 1].at : 0;
  const nums = seen.map((s) => s.v).filter((v) => typeof v === 'number');
  W.axis = axis(nums, W.axis);
  $('#light').className = on ? '' : 'off';
  setText($('#lt-from'), on ? trText('status.2MinAgo')`2 min ago` : trText('light.2MinBefore')`2 min before`);
  setText($('#lt-to'), on ? trText('status.now')`now` : trText('light.stopped')`stopped`);
  setText($('#lt-say'), W.miss < MISSES && W.last === undefined ? (on ? trText('status.readingTheLevel')`Reading the level.` : trText('light.noReading')`No reading.`)
    : sentence(W.miss < MISSES ? W.last : undefined, W.base, W.best));
  const y = $('#lt-y');
  y.textContent = '';
  let grid = W.axis ? '' : 'M0 0H100M0 100H100', edge = '', trace = '';
  $('#lt-limit').hidden = $('#lt-dot').hidden = true;
  $('#lt-plot').style.background = W.axis ? bands(W.axis) : '';
  if (W.axis) {
    const [lo, hi] = W.axis;
    const step = hi - lo <= 4 ? 1 : hi - lo <= 10 ? 2 : 5;
    for (let v = Math.ceil(lo / step) * step; v <= hi; v += step) {
      const t = el('span', null, signed(v, 0));
      t.style.top = down(v, lo, hi) + '%';
      y.append(t);
      grid += `M0 ${down(v, lo, hi)}H100`;
    }
    for (const v of [OPTICS.rx.winLo, OPTICS.rx.winHi]) if (v >= lo && v <= hi) edge += `M0 ${down(v, lo, hi)}H100`;
    const lim = OPTICS.rx.winLo;
    if (lim >= lo && lim <= hi) {
      const t = $('#lt-limit');
      t.hidden = false;
      t.style.top = down(lim, lo, hi) + '%';
      /* On the side of the limit where the oldest readings, at its left end, are not. */
      t.className = lim - lo < 1 || (nums[0] < lim && hi - lim >= 1) ? 'over' : '';
    }
    trace = path(seen, end, W.axis);
    /* The newest reading, only while there is light. */
    const v = seen.length ? seen[seen.length - 1].v : null;
    if (typeof v === 'number') { $('#lt-dot').hidden = false; $('#lt-dot').style.top = down(v, lo, hi) + '%'; }
  }
  $('#lt-line').setAttribute('d', trace);
  $('#lt-grid').setAttribute('d', grid);
  $('#lt-edge').setAttribute('d', edge);
  setAttr($('#lt-plot'), 'aria-label', trText('light.receiveLevelLast2Minutes')`Receive level, last 2 minutes: ${nums.length ? trText('light.toLast')`${dbm(Math.min(...nums))} to ${dbm(Math.max(...nums))}, last ${dbm(nums[nums.length - 1])}.` : trText('light.noReadingMore')`no reading.`}`);
  point();
}

/* What the pointer is on: the nearest reading, in words above the line. */
function point(e) {
  if (e) {
    const box = $('#lt-plot').getBoundingClientRect();
    W.aim = (e.clientX - box.left) / box.width * 100;
  }
  const off = W.aim === null || !W.seen.length;
  $('#lt-cross').hidden = off;
  $('#lt-at').textContent = '';
  if (off) return;
  const end = W.seen[W.seen.length - 1].at;
  const far = (s) => Math.abs(across(s.at, end) - W.aim);
  const s = W.seen.reduce((a, b) => (far(b) < far(a) ? b : a));
  $('#lt-cross').style.left = across(s.at, end) + '%';
  const ago = Math.round((end - s.at) / 1000);
  $('#lt-at').append(el('b', null, s.v === undefined ? trText('light.noAnswerMore')`No answer` : s.v === null ? trText('light.noLightMore')`No light` : dbm(s.v)),
    textNode(W.on ? (ago ? trText('light.sAgo')`, ${ago} s ago` : trText('light.now')`, now`) : trText('light.sBeforeStop')`, ${ago} s before stop`));
}

const note = (text) => { if ($('#lt-note').textContent !== text) setText($('#lt-note'), text); };

/* `heard` is false when no answer came at all, not only no reading in it. */
function take(w, v, heard) {
  const now = performance.now();
  /* Below the scale of the meter there is no light to speak of (linkcheck.js). */
  const lit = v !== undefined && v !== null && v >= OPTICS.rx.lo ? v : v === undefined ? undefined : null;
  const was = w.miss;
  w.miss = v === undefined ? was + 1 : 0;
  w.seen = trim([...w.seen, { at: now, v: lit }], now);
  if (v !== undefined) {
    if (w.base === undefined) w.base = lit;
    if (lit !== null && (w.best === null || lit > w.best)) w.best = lit;
    w.last = lit;
    liveRx(v);
  }
  note(w.miss < MISSES ? '' : heard ? trText('light.theStickAnswersButGives')`The stick answers, but gives no reading. This page keeps trying.`
    : trText('light.theStickDoesNotAnswer')`The stick does not answer. This page keeps trying. Some routers switch the port off while there is no light.`);
  draw();
  /* The rest of the page went grey meanwhile: the status poll need not wait for its turn. */
  if (v !== undefined && was >= MISSES) back();
}

async function tick(w) {
  const end = S.REBOOTING ? trText('light.stoppedTheStickIsRestarting')`Stopped: the stick is restarting.`
    : S.BUNDLING ? trText('light.stoppedTheStickIsBuilding')`Stopped: the stick is building the diagnostics bundle.`
    : document.hidden ? HIDDEN
    : performance.now() - w.from >= MAX_MS ? trText('light.stoppedByItselfAfter10')`Stopped by itself after 10 minutes.` : '';
  if (end) return stopLight(end);
  if (!OUT) {
    OUT = true;
    let v, why = '', heard = false;
    try {
      const j = await get('/api/light', { timeout: WAIT_MS });
      heard = true;
      v = reading(j);
    }
    catch (e) { why = (/-> HTTP (401|404)/.exec(e.message) || [])[1]; }
    finally { OUT = false; }
    if (w !== W || !w.on) return;
    if (why === '401') return stopLight(trText('light.stoppedSignInAgainTo')`Stopped: sign in again to go on.`);
    if (why === '404') {
      stopLight(trText('light.thisImageCannotShowThe')`This image cannot show the level live.`);
      $('#lt-go').hidden = $('#light').hidden = true;
      return $('#lt-note').focus();
    }
    take(w, v, heard);
  }
  w.timer = setTimeout(tick, ASK_MS, w);
}
const HIDDEN = trText('light.stoppedThisPageWasIn')`Stopped: this page was in the background.`;

function startLight() {
  W = { on: true, from: performance.now(), miss: 0, seen: [], base: undefined, best: null, last: undefined, axis: null, aim: null };
  setText($('#lt-go'), trText('light.stop')`Stop`);
  $('#light').hidden = false;
  note('');
  draw();
  return tick(W);
}

/* The last line stays, frozen, until the next start or a reload. */
function stopLight(why) {
  if (!W || !W.on) return;
  W.on = false;
  clearTimeout(W.timer);
  setText($('#lt-go'), trText('status.watchLive')`Watch live`);
  note(why);
  draw();
}

/* `again` reads the status once more, when answers return after an outage. */
function wireLight(again) {
  back = again;
  $('#lt-go').onclick = () => (W && W.on ? stopLight('') : startLight());
  const plot = $('#lt-plot');
  plot.onpointermove = plot.onpointerdown = point;
  /* A finger that lifts leaves the value there to be read. */
  plot.onpointerleave = (e) => { if (e.pointerType !== 'touch') { W.aim = null; point(); } };
  document.addEventListener('visibilitychange', () => { if (document.hidden) stopLight(HIDDEN); });
}

export { wireLight, stopLight, reading, trim, axis, sentence, path, bands };
