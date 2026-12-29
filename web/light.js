/*
 * Watch live: the receive level once a second, for somebody who cleans or moves
 * a connector. /api/light is one short diag run. The readings are in W of this
 * page and nowhere else: nothing is stored in the browser or on the stick, and
 * a reload or the next start drops them.
 *
 * It all stands beside #rx, not in it, because each status poll rebuilds that.
 * A reading is a number in dBm, null for no light, undefined for no answer.
 */
import { $, el, get } from './dom.js';
import { S } from './state.js';
import { OPTICS, signed, liveRx } from './status.js';

const ASK_MS = 1000;
const WAIT_MS = 10000;
const SPAN_MS = 120000;
const MAX_MS = 600000;
const MISSES = 3;

let W = null;      /* the watch on screen, running or frozen */
let OUT = false;   /* a request is out, also one of a watch that has ended */

/* All ones is 8.2 dBm: a sensor that did not answer, not light. */
function reading(j) {
  const m = /:\s*(-?\d+\.\d+|-inf)/.exec((j && j.raw) || '');
  if (!m || Number(m[1]) > 8) return undefined;
  return m[1] === '-inf' ? null : Number(m[1]);
}

const trim = (seen, now) => seen.filter((s) => s.at >= now - SPAN_MS);

/* Whole dB around the readings, 2 dB at least. The range before (`was`) stays
   while it holds them and is not far too wide, so the line does not jump. */
function axis(vals, was) {
  if (!vals.length) return was;
  const min = Math.min(...vals), max = Math.max(...vals);
  if (was && min >= was[0] && max <= was[1] && was[1] - was[0] <= 2 * Math.max(2, max - min) + 2) return was;
  let lo = Math.floor(min), hi = Math.ceil(max);
  while (hi - lo < 2) if (hi - max < min - lo) hi++; else lo--;
  return [lo, hi];
}

const dbm = (v) => signed(v, 2) + ' dBm';

/* Above the window more light is not better, so there it is only stronger. */
function sentence(v, base, best) {
  const hot = best > OPTICS.rx.winHi;
  const top = best === null ? '' : ` ${hot ? 'Strongest' : 'Best'} so far ${dbm(best)}.`;
  if (v === null) return 'No light.' + top;
  if (base === null) return 'There is light now, and there was none when you started.' + top;
  const d = Math.round((v - base) * 100) / 100;
  if (Math.abs(d) < 0.1) return 'No change since you started.' + top;
  const word = d > 0 ? (hot ? 'stronger' : 'better') : (hot ? 'weaker' : 'worse');
  return `${Math.abs(d).toFixed(1)} dB ${word} than when you started.` + top;
}

/* The line as an SVG path in percent of the box, broken at every gap. */
function path(seen, end, [lo, hi]) {
  let d = '', up = true;
  for (const s of seen) {
    if (typeof s.v !== 'number') { up = true; continue; }
    d += `${up ? 'M' : 'L'}${across(s.at, end)} ${down(s.v, lo, hi)}${up ? 'h.01' : ''}`;
    up = false;
  }
  return d;
}
const across = (at, end) => +(100 - (end - at) / SPAN_MS * 100).toFixed(2);
const down = (v, lo, hi) => +((hi - v) / (hi - lo) * 100).toFixed(2);

function draw() {
  const { seen, on } = W;
  const end = seen.length ? seen[seen.length - 1].at : 0;
  const nums = seen.map((s) => s.v).filter((v) => typeof v === 'number');
  W.axis = axis(nums, W.axis);
  $('#light').className = on ? '' : 'off';
  $('#lt-from').textContent = on ? '2 min ago' : '2 min before';
  $('#lt-to').textContent = on ? 'now' : 'stopped';
  $('#lt-say').textContent = W.last !== undefined ? sentence(W.last, W.base, W.best) : on ? 'Reading the level.' : 'No reading.';
  const y = $('#lt-y');
  y.textContent = '';
  let grid = W.axis ? '' : 'M0 0H100M0 100H100', edge = '', trace = '';
  $('#lt-limit').hidden = true;
  if (W.axis) {
    const [lo, hi] = W.axis;
    const step = hi - lo <= 4 ? 1 : hi - lo <= 10 ? 2 : 5;
    for (let v = Math.ceil(lo / step) * step; v <= hi; v += step) {
      const t = el('span', null, signed(v, 0));
      t.style.top = down(v, lo, hi) + '%';
      y.append(t);
      grid += `M0 ${down(v, lo, hi)}H100`;
    }
    const lim = OPTICS.rx.winLo;
    if (lim >= lo && lim <= hi) {
      edge = `M0 ${down(lim, lo, hi)}H100`;
      const t = $('#lt-limit');
      t.hidden = false;
      t.style.top = down(lim, lo, hi) + '%';
      t.className = lim - lo < 1 ? 'over' : '';
    }
    trace = path(seen, end, W.axis);
  }
  $('#lt-line').setAttribute('d', trace);
  $('#lt-grid').setAttribute('d', grid);
  $('#lt-edge').setAttribute('d', edge);
  $('#lt-plot').setAttribute('aria-label', 'Receive level, last 2 minutes: '
    + (nums.length ? `${dbm(Math.min(...nums))} to ${dbm(Math.max(...nums))}, last ${dbm(nums[nums.length - 1])}.` : 'no light.'));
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
  $('#lt-at').append(el('b', null, s.v === undefined ? 'No answer' : s.v === null ? 'No light' : dbm(s.v)),
    W.on ? (ago ? `, ${ago} s ago` : ', now') : `, ${ago} s before stop`);
}

const note = (text) => { if ($('#lt-note').textContent !== text) $('#lt-note').textContent = text; };

function take(w, v) {
  const now = performance.now();
  /* Below the scale of the meter there is no light to speak of (linkcheck.js). */
  const lit = v !== undefined && v !== null && v >= OPTICS.rx.lo ? v : v === undefined ? undefined : null;
  w.miss = v === undefined ? w.miss + 1 : 0;
  w.seen = trim([...w.seen, { at: now, v: lit }], now);
  if (v !== undefined) {
    if (w.base === undefined) w.base = lit;
    if (lit !== null && (w.best === null || lit > w.best)) w.best = lit;
    w.last = lit;
    liveRx(v);
  }
  note(w.miss ? 'No answer. Trying again.' : '');
  draw();
}

async function tick(w) {
  const why = S.REBOOTING ? 'Stopped: the stick is restarting.'
    : S.BUNDLING ? 'Stopped: the stick is building the diagnostics bundle.'
    : document.hidden ? HIDDEN
    : performance.now() - w.from >= MAX_MS ? 'Stopped by itself after 10 minutes.' : '';
  if (why) return stopLight(why);
  if (!OUT) {
    OUT = true;
    let v, old = false;
    try { v = reading(await get('/api/light', { timeout: WAIT_MS })); }
    catch (e) { old = /-> HTTP 404/.test(e.message); }
    finally { OUT = false; }
    if (w !== W || !w.on) return;
    if (old) {
      stopLight('This image cannot show the level live.');
      $('#lt-go').hidden = $('#light').hidden = true;
      return $('#lt-note').focus();
    }
    take(w, v);
    if (w.miss >= MISSES) return stopLight('Stopped: three readings in a row failed. '
      + 'Some routers switch the port off while there is no light.');
  }
  w.timer = setTimeout(tick, ASK_MS, w);
}
const HIDDEN = 'Stopped: this page was in the background.';

function startLight() {
  W = { on: true, from: performance.now(), miss: 0, seen: [], base: undefined, best: null, last: undefined, axis: null, aim: null };
  $('#lt-go').textContent = 'Stop';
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
  $('#lt-go').textContent = 'Watch live';
  note(why);
  draw();
}

function wireLight() {
  $('#lt-go').onclick = () => (W && W.on ? stopLight('') : startLight());
  const plot = $('#lt-plot');
  plot.onpointermove = plot.onpointerdown = point;
  /* A finger that lifts leaves the value there to be read. */
  plot.onpointerleave = (e) => { if (e.pointerType !== 'touch') { W.aim = null; point(); } };
  document.addEventListener('visibilitychange', () => { if (document.hidden) stopLight(HIDDEN); });
}

export { wireLight, stopLight, reading, trim, axis, sentence, path };
