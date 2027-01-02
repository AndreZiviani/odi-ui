/*
 * The Status tab: optical meters and the registration ladder.
 *
 * The device parses nothing it does not have to -- /api/status returns diag's
 * raw output and the splitting happens here, which means adding a status field
 * costs no C and no reflash.
 */

import { $, el, reconcile } from './dom.js';
import { renderFlow } from './flow.js';
import { renderOverview } from './overview.js';
import { homeHead, homeLine, homeFinding, homeRouter, homeAlarms, homeStick } from './home.js';

/* diag echoes each command after its "RTK.0> " prompt, so the reply splits back
 * into per-command sections on that marker. */
function sections(raw) {
  const out = {};
  const parts = raw.split('RTK.0> ');
  for (const p of parts) {
    const nl = p.indexOf('\n');
    if (nl < 0) continue;
    out[p.slice(0, nl).trim()] = p.slice(nl + 1);
  }
  return out;
}

const num = (s, re) => { const m = re.exec(s || ''); return m ? m[1] : null; };

/*
 * Optical power, on a scale.
 *
 * A bare number does not tell you whether -23 dBm is healthy. The window drawn
 * on the scale is the GPON class B+ range this optics is specified for, and
 * the two dimension lines under it are the margin to each edge -- which is
 * the number that actually decides whether a line will survive a dirty
 * connector or a new splice. The edge names are the ones a power-meter
 * datasheet uses: sensitivity is the weakest light the receiver still
 * decodes, overload the strongest.
 */
/*
 * The windows are the ONU figures for optical budget class B+ in ITU-T
 * G.984.2 Amendment 1: mean launched power +0.5 to +5 dBm, receiver
 * sensitivity -27 dBm, overload -8 dBm. (The OLT side of B+ differs --
 * +1.5 to +5 launched, -28 sensitivity -- and is not what this stick is.)
 */
const OPTICS = {
  rx: { name: 'Receive', lo: -30, hi: -4, winLo: -27, winHi: -8,
        loName: 'sensitivity', hiName: 'overload', note: 'Class B+ receive window' },
  tx: { name: 'Transmit', lo: -3, hi: 8, winLo: 0.5, winHi: 5,
        loName: 'minimum', hiName: 'maximum', note: 'Class B+ launch power' },
};
/*
 * "Near the edge" is the outer 16% of the window at each end, not a fixed
 * figure: about 3 dB of the 19 dB receive window, about 0.7 dB of the
 * 4.5 dB launch window. A fixed 3 dB was more than half the launch window,
 * so a healthy +2.15 dBm transmitter read as marginal on every stick.
 */
const TIGHT_SHARE = 0.16;
const tight = (spec) => (spec.winHi - spec.winLo) * TIGHT_SHARE;

/* The receive meter of Home: the same scale, in plain words. */
const HOME_RX = { ...OPTICS.rx, name: 'Signal from your ISP', loName: 'the weak limit', hiName: 'the strong limit',
  note: 'Good signal range', says: { ok: 'Good', warn: 'Close to the limit', bad: 'Out of range' },
  foot: `Good from \u2212${-OPTICS.rx.winLo} to \u2212${-OPTICS.rx.winHi} dBm` };

/* A real minus sign, not a hyphen: the readout face draws the two differently. */
const signed = (v, d) => (v < 0 ? '−' : '') + Math.abs(v).toFixed(d);

/* Two dimension lines side by side: one too short for its whole label keeps
   the figure and drops the edge name, or the two labels run into each other
   ("1.6 dB to min 2.9 dB to maximum"). It needs the drawn widths, so it runs
   again whenever the meter changes size: a window resize, or the Status tab
   shown again after the meter was drawn while it was hidden (width 0). */
function fitDims(host) {
  const dims = host.querySelector('.m-dims');
  if (!dims || dims.children.length < 2) return;
  for (const d of dims.children) {
    d.classList.remove('short');
    d.classList.toggle('short', d.children[0].offsetWidth > d.offsetWidth);
  }
}
const fitObserver = typeof ResizeObserver === 'function'
  ? new ResizeObserver((entries) => { for (const e of entries) fitDims(e.target); })
  : null;

function meter(hostSel, spec, value) {
  const host = $(hostSel);
  const unit = spec.unit || 'dBm';
  const dig = spec.digits === undefined ? 2 : spec.digits;
  host.textContent = '';
  const pct = (v) => ((Math.max(spec.lo, Math.min(spec.hi, v)) - spec.lo) / (spec.hi - spec.lo)) * 100;

  let verdict = 'none';
  let say = 'No reading';
  if (value !== null) {
    const m = Math.min(value - spec.winLo, spec.winHi - value);
    if (value < spec.winLo || value > spec.winHi) { verdict = 'bad'; say = 'Out of window'; }
    else if ((spec.upperOnly ? spec.winHi - value : m) < tight(spec)) { verdict = 'warn'; say = 'Near the edge'; }
    else { verdict = 'ok'; say = 'In window'; }
  }
  if (spec.says && spec.says[verdict]) say = spec.says[verdict];
  host.className = 'meter v-' + verdict;

  const head = el('div', 'm-head');
  head.append(el('h2', 'm-name', spec.name), el('span', 'm-verdict', say));
  host.append(head);

  const read = el('div', 'm-read');
  read.append(el('span', 'num', value === null ? '—' : signed(value, dig)), el('span', 'unit', unit));
  host.append(read);

  const scale = el('div', 'scale');
  scale.style.setProperty('--n', String(spec.hi - spec.lo));
  const win = el('div', spec.upperOnly ? 'win upper' : 'win');
  win.style.left = pct(spec.winLo) + '%';
  win.style.width = (pct(spec.winHi) - pct(spec.winLo)) + '%';
  win.style.setProperty('--t', TIGHT_SHARE * 100 + '%');
  win.title = spec.upperOnly
    ? 'Green: the window. Yellow: the upper ' + TIGHT_SHARE * 100 + ' %, near the limit.'
    : 'Green: the middle of the window. Yellow: the outer ' + TIGHT_SHARE * 100 + ' % at each end, near the edge.';
  /* Outside the window, on both sides. */
  const below = el('div', 'out lo');
  below.style.width = pct(spec.winLo) + '%';
  const above = el('div', 'out hi');
  above.style.width = (100 - pct(spec.winHi)) + '%';
  below.title = above.title = 'Outside the window';
  scale.append(below, above, el('div', 'ticks'), win);
  if (value !== null) {
    const n = el('div', 'needle');
    n.style.left = pct(value) + '%';
    scale.append(n);
  }
  const lab = el('div', 'm-ticks');
  const step = spec.hi - spec.lo > 15 ? 5 : 2;
  for (let v = Math.ceil(spec.lo / step) * step; v <= spec.hi; v += step) {
    const t = el('span', null, signed(v, 0));
    t.style.left = pct(v) + '%';
    lab.append(t);
  }

  /* Dimension lines: edge to needle, both sides. Outside the window there is
     only one, from the edge that was crossed, and it says by how much. */
  const dims = el('div', 'm-dims');
  const dim = (a, b, text, cls) => {
    const d = el('div', 'dim' + (cls ? ' ' + cls : ''));
    d.style.left = Math.min(pct(a), pct(b)) + '%';
    d.style.width = Math.abs(pct(b) - pct(a)) + '%';
    /* The figure always shows; the edge name goes first when the line is
       too short to hold both (a narrow screen, a reading near an edge). */
    const [fig, ...rest] = text.split(' dB ');
    const t = el('span', null, fig + ' dB');
    t.append(el('em', null, ' ' + rest.join(' dB ')));
    d.append(t);
    dims.append(d);
  };
  let label = spec.name + ': no reading.';
  if (value !== null) {
    const toLo = value - spec.winLo;
    const toHi = spec.winHi - value;
    if (toLo < 0) {
      dim(value, spec.winLo, `${(-toLo).toFixed(1)} dB below ${spec.loName}`, 'over lo');
      label = `${signed(value, dig)} ${unit}, ${(-toLo).toFixed(1)} dB below the ${spec.loName} edge.`;
    } else if (toHi < 0) {
      dim(spec.winHi, value, `${(-toHi).toFixed(1)} dB over ${spec.hiName}`, 'over hi');
      label = `${signed(value, dig)} ${unit}, ${(-toHi).toFixed(1)} dB over the ${spec.hiName} edge.`;
    } else {
      dim(spec.winLo, value, `${toLo.toFixed(1)} dB to ${spec.loName}`, toLo < tight(spec) && !spec.upperOnly ? 'tight' : '');
      dim(value, spec.winHi, `${toHi.toFixed(1)} dB to ${spec.hiName}`, toHi < tight(spec) ? 'tight' : '');
      label = `${signed(value, dig)} ${unit}: ${toLo.toFixed(1)} dB above ${spec.loName}, `
        + `${toHi.toFixed(1)} dB below ${spec.hiName}.`;
    }
  }
  const inst = el('div', 'instrument');
  inst.setAttribute('role', 'img');
  inst.setAttribute('aria-label', label + ' ' + spec.note + ', '
    + signed(spec.winLo, 1) + ' to ' + signed(spec.winHi, 1) + ' ' + unit + '.');
  inst.append(scale, lab, dims);
  host.append(inst);
  fitDims(host);
  if (fitObserver && !host.dataset.fit) { host.dataset.fit = '1'; fitObserver.observe(host); }
  const foot = el('p', 'm-note');
  foot.textContent = spec.foot || `${spec.note}, ${signed(spec.winLo, 1)} to ${signed(spec.winHi, 1)} ${unit}`;
  host.append(foot);
  return { verdict, value };
}

/*
 * What the OLT says about itself in the PON-ID message (G.984.3 Annex C),
 * as the odi-oss driver decodes it: the class of the fibre plant and its own
 * launch power, TOL, in 0.1 dB above -30 dBm, 65535 when it sends none.
 * Launch power less what arrives here is what the path between them loses:
 * fibre, splitters, connectors. With the reach extender flag the power is
 * the extender's, and the path is the one from it. A line under the receive
 * meter; nothing when the OLT sends no PON-ID or no power, or without a
 * receive reading. The receive reading may be a few dB off (SFF-8472), and
 * so may this. The identifier in the line is not shown.
 */
const ODN_CLASS = ['A', 'B', 'B+', 'C', 'C+'];
/* The loss each class allows between OLT and ONU, ITU-T G.984.2 (B+ and C+
   from its amendments). Drawn as a third meter, the same instrument as the
   receive and transmit ones: the class range is the window, and what is left
   to its upper figure is what a dirty connector, a new splice or a longer
   route may still cost. Without a class the OLT names, no window can be
   drawn, and the figure goes on a plain line under the receive meter. */
const ODN_LOSS = { A: [5, 20], B: [10, 25], 'B+': [13, 28], C: [15, 30], 'C+': [17, 32] };
function pathLoss(st, rxv) {
  const host = $('#loss');
  host.hidden = true;
  const m = /odn_class (\d+) reach_extender (\d+) tol (\d+)/.exec((st && st.pon_id) || '');
  if (!m || rxv === null || Number(m[3]) >= 65535) return null;
  const tol = -30 + Number(m[3]) / 10;
  const loss = tol - rxv;
  const cls = ODN_CLASS[Number(m[1])];
  const who = m[2] === '1' ? 'Reach extender' : 'OLT';
  const r = ODN_LOSS[cls];
  if (!r) {
    $('#rx').append(el('p', 'm-note', `Path loss about ${loss.toFixed(1)} dB (${who} sends ${signed(tol, 1)} dBm)`));
    return loss;
  }
  host.hidden = false;
  meter('#loss', {
    name: 'Path loss', unit: 'dB', digits: 1, lo: r[0] - 8, hi: r[1] + 5, winLo: r[0], winHi: r[1],
    loName: 'class minimum', hiName: 'class limit', note: `Class ${cls} loss range`, upperOnly: true,
    foot: `Estimate. ${who} sends ${signed(tol, 1)} dBm, class ${cls}: ${r[0]} to ${r[1]} dB`,
  }, loss);
  return loss;
}

/*
 * The equalisation delay the OLT set in its last Ranging_Time (G.984.3
 * 9.2.3.4), in bits at 1.24416 Gbit/s, as the odi-oss driver decodes it.
 * The OLT sets it to its own reference delay less the round trip it
 * measured, so a longer round trip gives a smaller figure. That reference
 * is the OLT's own and never sent, so no distance follows from one figure.
 * The round trip is not the fibre alone: the stick's response time is in
 * it too, so a change is given as the fibre it equals (half a bit time in
 * fibre, group index 1.468, about 8.2 cm of one way), not as fibre that
 * was added, and holds only while the OLT keeps its reference.
 * A ranging after a reboot moves the figure by a bit or two on a path that
 * did not change. So the page keeps a settled figure, base, and moves it
 * only when a reading is EQD_NOISE bits or more away from it: small steps
 * neither clear a change already shown nor hide a drift that adds up. With
 * a move it keeps the figure it moved from and the day this browser first
 * saw the new one (the driver keeps no time of the ranging). All of it in
 * this browser only (localStorage). A Ranging_Time for the protection path
 * is not the path this ONU ranged on, and the driver applies none, so it is
 * not shown and not kept. A row under Registration; hidden on
 * "ranging_time none" or without the line.
 */
const EQD_KEY = 'odi-ui.eqd';
const M_PER_BIT = 0.0821;
const EQD_NOISE = 25;
function eqdState(v) {
  const whole = (x) => Number.isSafeInteger(x) && x >= 0;
  if (!v || !whole(v.base)) return null;
  if (v.from === null && v.at === null) return v;
  if (!whole(v.from) || !Number.isFinite(v.at) || Number.isNaN(new Date(v.at).getTime())) return null;
  return v;
}
function eqd(st, now) {
  const host = $('#ranging');
  host.hidden = true;
  host.textContent = '';
  const m = /^eqd_bits (\d+) protection_path 0\b/.exec((st && st.ranging) || '');
  if (!m) return null;
  const bits = Number(m[1]);
  let kept = null;
  try { kept = eqdState(JSON.parse(localStorage.getItem(EQD_KEY) || 'null')); } catch (e) { kept = null; }
  let next = kept;
  if (!kept) next = { base: bits, from: null, at: null };
  else if (Math.abs(bits - kept.base) >= EQD_NOISE) {
    next = { base: bits, from: kept.base, at: now === undefined ? Date.now() : now };
  }
  if (next !== kept) {
    try { localStorage.setItem(EQD_KEY, JSON.stringify(next)); } catch (e) { /* not kept */ }
  }
  const dt = el('dt', null, 'EqD');
  dt.title = 'Equalisation delay the OLT set at ranging. It depends on a reference only the OLT knows, '
    + 'so it gives no distance.';
  const dd = el('dd', 'num', `${bits} bit`);
  dd.append(el('em', null, ` ${(bits / 1244.16).toFixed(1)} µs`));
  host.append(dt, dd);
  const shown = next.from !== null;
  if (shown) {
    const d = next.base - next.from;
    const since = el('dt', null, 'Changed');
    since.title = 'Against the settled figure before it, as this browser saw it. Given as the fibre it equals: '
      + 'it also moves when the OLT changes its reference or the stick its response time.';
    host.append(since, el('dd', 'num',
      `${d < 0 ? '−' : '+'}${Math.abs(d)} bit ≈ ${d < 0 ? '+' : '−'}${(Math.abs(d) * M_PER_BIT).toFixed(0)} m fibre, `
      + new Date(next.at).toISOString().slice(0, 10)));
  }
  host.hidden = false;
  return { bits, base: next.base, from: next.from, shown };
}

const LOS_NOTE = 'Many routers switch this port off while there is no light, so this page may stop '
  + 'answering until the fibre is back. That alone does not mean the stick is broken.';

/* O1 to O5 is a real sequence — an ONU climbs it on every registration — which
   is the one thing on this page worth numbering. */
const STATES = {
  O1: 'Initial', O2: 'Standby', O3: 'Serial number',
  O4: 'Ranging', O5: 'Operational', O6: 'Intermittent', O7: 'Emergency stop',
};

/* What the stick does in each state, under the ladder. Nothing in O5, where the
   headline says how the line is. */
const STATE_SAYS = {
  O1: 'The stick is not yet reading a signal from the OLT.',
  O2: 'The stick reads the signal of the OLT and waits for it to say how to send.',
  O3: 'The stick answers when the OLT looks for serial numbers, and waits for the OLT to give it an ID.',
  O4: 'The OLT gave the stick an ID and is timing its answers (ranging).',
  O6: 'The signal dropped. The stick sends nothing and waits a short time for the OLT to take it back, then starts over.',
  O7: 'The OLT told this stick to stop sending, so its laser is off.',
};

/* The five steps in `host`: also those of the live view of the setup wizard. */
function drawLadder(host, state) {
  host.textContent = '';
  const n = state ? Number(state.slice(1)) : 0;
  for (let i = 1; i <= 5; i++) {
    const li = el('li', null, 'O' + i);
    li.title = STATES['O' + i];
    if (i === n) li.setAttribute('aria-current', 'step');
    /* O6 and O7 are outside the ladder: the line left O5. */
    if (i < n && n <= 5) li.classList.add('done');
    if (i === n) li.classList.add('here');
    host.append(li);
  }
}

function ladder(state) {
  drawLadder($('#ladder'), state);
  const say = $('#statesay');
  say.textContent = STATE_SAYS[state] || '';
  say.hidden = !say.textContent;
  const note = $('#statenote');
  note.classList.toggle('bad', state !== 'O5');
  note.textContent = !state ? 'No state reported.'
    : state === 'O5' ? 'Operational. The line is registered.'
    : (STATES[state] || state) + ': not yet operational.';
}
/*
 * How long the line has been in its state, from /api/status in_state_s
 * (odi-oss: whole seconds since the last ONU state change, on the monotonic
 * clock). In O5 that is the time since the line last came up, apart from
 * the stick uptime: a pulled fibre restarts it. Outside O5 it is the time in
 * that one state, not since the line went down, so it is named by state.
 * Hidden without the member (an older image or the stock firmware).
 */
function lineUp(state, st) {
  const host = $('#lineup');
  host.textContent = '';
  const t = state ? upFor(st && st.in_state_s) : null;
  if (t !== null) {
    const dt = el('dt', null, state === 'O5' ? 'Line up' : 'In ' + state);
    dt.title = state === 'O5'
      ? 'Since the ONU last reached O5. Any drop, a pulled fibre included, starts it over; a reboot of the stick does too.'
      : 'Time in this state alone, not since the line went down.';
    host.append(dt, el('dd', 'num', t));
  }
  const drop = lastDrop(state, st);
  if (drop !== null) {
    const dt = el('dt', null, 'Last drop');
    dt.title = 'The last time the line left O5 since the stick restarted. Only that one is shown.';
    host.append(dt, el('dd', null, drop));
  }
  host.hidden = t === null && drop === null;
}

/*
 * The last drop out of O5 in words, from /api/status last_drop (confd reads it
 * from the drop record of the odi-oss driver), or null without the member.
 * The stick gives the drop as seconds of its uptime, so the time of day is
 * worked out from the clock of this browser and does not need NTP on the
 * stick. It is a plain row, never an alarm: what is wrong now is said above.
 */
const DROP_CAUSES = {
  los: 'light lost',
  lof: 'signal lost',
  deactivate_onu_id: 'the OLT deactivated the stick',
  disable_serial_number: 'the OLT disabled the serial number',
  no_grants: 'the OLT gave no upload time',
  deactivate: 'stopped on the stick',
  gpondeact: 'stopped on the stick',
  gponact: 'restarted on the stick',
  gponhold: 'stopped on the stick',
};

function took(ms) {
  const s = Math.round(ms / 1000);
  if (s < 1) return 'under a second';
  if (s < 60) return s + ' s';
  if (s < 3600) return Math.floor(s / 60) + ' min' + (s % 60 ? ' ' + (s % 60) + ' s' : '');
  return upFor(String(s));
}

function lastDrop(state, st, now = Date.now()) {
  const d = st && st.last_drop;
  if (d === 'none') return 'None since the stick restarted';
  const whole = (v) => (/^\d+$/.test(v ?? '') ? Number(v) : null);
  const up = whole(st && st.uptime);
  const at = d ? whole(d.at) : null;
  if (up === null || at === null) return null;
  const when = new Date(now - Math.max(0, up - at) * 1000);
  const days = Math.round((new Date(now).setHours(0, 0, 0, 0) - new Date(when).setHours(0, 0, 0, 0)) / 86400000);
  const day = days === 0 ? 'today' : days === 1 ? 'yesterday'
    : 'on ' + when.toLocaleDateString([], { day: 'numeric', month: 'short' });
  const parts = [when.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) + ' ' + day,
    Object.prototype.hasOwnProperty.call(DROP_CAUSES, d.cause) ? DROP_CAUSES[d.cause] : 'cause not known'];
  /* A fibre pulled slowly: the OLT gave up a moment before the light went. */
  if (d.then === 'los') parts.push('then the light was lost');
  /* The record lost the later drops: how long this one lasted is not known. */
  if (d.again === '1') return parts.join(', ') + ', and it dropped again after that';
  let back = whole(d.back_ms);
  /* Back after the record closed: the O5 under way began then. */
  const inO5 = whole(d.o5_s);
  if (back === null && inO5 !== null && up - inO5 >= at) back = (up - inO5 - at) * 1000;
  if (back !== null) parts.push('back after ' + took(back));
  else if (state && state !== 'O5') parts.push('not back yet');
  return parts.join(', ');
}

/*
 * The SoC temperature, from /api/status chip_temp (the kernel hwmon sensor,
 * read by confd; absent on an image without it). Only the alarms the kernel
 * raised decide anything: this page holds no limit of its own, and the limits
 * it quotes are the ones the stick reports.
 */
const deg = (v) => Math.round(v) + ' \u00b0C';

function chipRow(chip) {
  const t = signed(chip.celsius, 1) + ' \u00b0C';
  const level = chip.crit_alarm ? 'critical' : chip.max_alarm ? 'warning' : null;
  if (!level) return [t, 'num'];
  const lim = level === 'critical' ? chip.crit : chip.max;
  return [`${t}, above the ${level} limit` + (typeof lim === 'number' ? ` (${deg(lim)})` : ''),
    level === 'critical' ? 'bad' : 'warn'];
}

/*
 * How long the stick has been up, from /api/status uptime (whole seconds),
 * to the minute, as days, hours and minutes. Null without the member.
 */
function upFor(sec) {
  if (!/^\d+$/.test(sec || '')) return null;
  const n = Number(sec);
  if (n < 60) return 'under a minute';
  const d = Math.floor(n / 86400), h = Math.floor((n % 86400) / 3600), m = Math.floor((n % 3600) / 60);
  return d ? `${d} d ${h} h ${m} min` : h ? `${h} h ${m} min` : `${m} min`;
}

/*
 * Why the previous boot ended, from /api/status prev_boot: the odi-oss
 * kernel's "previous boot:" line, which ends in reason=<name>[:<detail>]
 * (odi_ramlog.c; the names are in odi-oss docs/HACKING.md). Returns
 * [text, class], or null without the member. A name this page does not know
 * is shown as the kernel wrote it.
 */
const REASONS = {
  power: ['Power loss or cold start', ''],
  reboot: ['Restart', ''],
  halt: ['Halt', ''],
  poweroff: ['Power off', ''],
  panic: ['Kernel panic', 'bad'],
  oops: ['Kernel oops', 'bad'],
  wdt_client: ['Watchdog: a service stopped answering', 'warn'],
  wdt_mem: ['Watchdog: memory ran low', 'warn'],
  wdt_userland: ['Watchdog: the boot was not confirmed', 'warn'],
  wdt_cpu_rx: ['Watchdog: the CPU port stopped receiving', 'warn'],
  unknown: ['Unknown: a hang or an older image', 'warn'],
};

function prevBoot(line) {
  /* The kernel cuts the client name to [A-Za-z0-9._-] and writes '?' for an
     empty one (odi_ramlog_reason_str), so the token holds no space. */
  const m = /(?:^| )reason=([a-z0-9_]+)(?::([A-Za-z0-9._?-]+))?\s*$/.exec(line || '');
  if (!m) return null;
  const r = Object.prototype.hasOwnProperty.call(REASONS, m[1]) ? REASONS[m[1]] : null;
  if (!r) return [m[2] ? `${m[1]}: ${m[2]}` : m[1], 'warn'];
  if (m[1] === 'wdt_client' && m[2]) return [`Watchdog: ${m[2]} stopped answering`, 'warn'];
  return r;
}

/* The header bar on every view: only the critical alarm raises it. */
function chipBar(chip) {
  const bar = $('#chipbanner');
  const hot = !!(chip && chip.crit_alarm);
  bar.hidden = !hot;
  const p = $('#chip-text');
  p.textContent = '';
  if (!hot) return;
  p.append(el('strong', null, 'The chip is very hot'),
    document.createTextNode(` (${deg(chip.celsius)}${typeof chip.crit === 'number' ? ', limit ' + deg(chip.crit) : ''}). `
      + 'Check the airflow around the router\'s SFP cage.'));
}

/*
 * How full the downstream of the whole PON is, every ONU on the fibre
 * together. The OLT fills what nobody needs with idle GEM frames, five
 * bytes each, and they are addressed to nobody, so the share of a frame
 * that was not idle is what the OLT sent to somebody. An estimate:
 *
 *   - the frame header (PCBd, with the bandwidth map), GEM headers and
 *     management traffic count as used, so a PON with no traffic at all
 *     reads a little above zero;
 *   - with FEC on, the 16 parity bytes of each of the 153 code words of a
 *     frame carry nothing and are taken out first;
 *   - an OLT may send dummy frames instead of idle ones (G.984.3 lets it,
 *     to control the idle pattern); they would read as load;
 *   - downstream only: nothing here says how busy the upstream is.
 *
 * Counted against the superframe counter (one per 125 us frame, 30 bits)
 * rather than the clock, so the poll interval drops out. confd takes the
 * members from one read of /proc/odi_gpon/counters, where the driver puts
 * the frame count of the sample its totals come from (src/status.c).
 *
 * Returns { pct, mbps, of } (of: what the frames can carry, less with FEC
 * on), or null, rather than a clamped figure, on the
 * first poll and whenever the interval cannot be trusted: FEC changed, the
 * idle count went backwards (a reboot), the driver read the idle register
 * full meanwhile, the frame count moved more than the time between the
 * polls allows (the line re-locked), or the result is outside 0 to 100 %.
 *
 * The page asks /api/ponload every second besides the status poll, and the
 * driver samples once a second too, so two reads can land on the same
 * sample: no frames between them. That read keeps the earlier one as the
 * start and gives the last figure again. For the same reason a window can
 * hold one sample more than the clock between the reads, which the re-lock
 * bound allows for.
 */
const PON_FRAME = 38880;        /* bytes in 125 us at 2.488 Gbit/s */
const PON_FEC_PARITY = 153 * 16;
const GEM_IDLE = 5;
let PREV_PON = null;
let LAST_PON = null;
function ponLoad(st) {
  const sf = Number(st && st.ds_superframe);
  const fec = st && typeof st.ds_fec === 'string' ? st.ds_fec.trim() : '';
  const sat = st && typeof st.ds_gem_idle_sat === 'string' ? Number(st.ds_gem_idle_sat) : 0;
  let idle = null;
  try { idle = BigInt(String(st && st.ds_gem_idle).trim()); } catch (e) { /* not there */ }
  if (!st || typeof st.ds_superframe !== 'string' || !Number.isFinite(sf) || !Number.isFinite(sat)
      || idle === null) {
    PREV_PON = null;
    LAST_PON = null;
    return null;
  }
  const now = Date.now();
  const prev = PREV_PON;
  /* The same driver sample as the last read: nothing new to work out. */
  if (prev && sf === prev.sf && idle === prev.idle && fec === prev.fec && sat === prev.sat) return LAST_PON;
  PREV_PON = { at: now, sf, idle, fec, sat };
  LAST_PON = null;
  if (!prev || idle < prev.idle || fec !== prev.fec || sat !== prev.sat) return null;
  const frames = (sf - prev.sf + 0x40000000) % 0x40000000;
  if (frames <= 0 || frames > (now - prev.at + 1000) * 8 * 1.1 + 16) return null;
  const payload = PON_FRAME - (fec === '1' ? PON_FEC_PARITY : 0);
  const used = payload - Number(idle - prev.idle) * GEM_IDLE / frames;
  const pct = 100 * used / payload;
  if (pct < 0 || pct > 100) return null;
  LAST_PON = { pct, mbps: used * 8 * 8000 / 1e6, of: payload * 8 * 8000 / 1e6 };
  return LAST_PON;
}

const ponPct = (v) => (v < 10 ? v.toFixed(1) : v.toFixed(0));

/* Where the figure stands between an empty and a full PON, taken from the
   figure as it is shown. Bands for the eye, not limits of anything. */
const ponBand = (v) => (v >= 80 ? 'hi' : v >= 50 ? 'mid' : 'lo');

/* The section of its own: shown when the driver has the counters. The
   figure as the meters show theirs, and a bar for its place between an
   empty and a full PON. A dash outside O5, where there is no downstream to
   measure. */
function renderPon(st, state) {
  const block = $('#ponblock');
  const have = !!st && typeof st.ds_superframe === 'string' && typeof st.ds_gem_idle === 'string';
  block.hidden = !have;
  const host = $('#pon');
  host.textContent = '';
  if (!have) { ponLoad(null); return; }
  const live = state === 'O5';
  const load = live ? ponLoad(st) : (ponLoad(null), null);

  const read = el('div', 'm-read');
  /* Only a figure is set in the readout face; the wait for one is said plainly. */
  read.append(el('span', load ? 'num' : 'pon-wait', load ? '\u2248 ' + ponPct(load.pct) : (live ? 'measuring' : '\u2014')));
  if (load) read.append(el('span', 'unit', '% of the downstream in use'));
  host.append(read);
  if (load) {
    host.append(el('p', 'pon-rate',
      `\u2248 ${load.mbps < 100 ? load.mbps.toFixed(1) : load.mbps.toFixed(0)} of ${load.of.toFixed(0)} Mbit/s sent to all ONUs`));
  }

  const bar = el('div', 'scale pon-bar');
  bar.style.setProperty('--n', '10');
  bar.append(el('div', 'ticks'));
  if (load) {
    const fill = el('div', 'pon-fill ' + ponBand(Number(ponPct(load.pct))));
    fill.style.width = Math.max(0.5, Math.round(load.pct * 10) / 10) + '%';
    bar.append(fill);
  }
  const lab = el('div', 'm-ticks');
  for (const v of [0, 25, 50, 75, 100]) {
    const t = el('span', null, v + ' %');
    t.style.left = v + '%';
    lab.append(t);
  }
  host.append(bar, lab);
}

/*
 * Errors and drops: the totals /api/ponload carries, every second. The stick
 * keeps no history, so every subtraction here is against what this page read
 * before, and it goes when the page does. A member the answer does not carry
 * hides its row; it is never shown as 0.
 *
 * Restart: the uptime went back, or grew much less than the time between the
 * two reads (the stick restarted while the tab was hidden). The port counters
 * are 32 bits and wrap; a fall from the top quarter of the range is a wrap,
 * any other fall means the counters started over. Either drops the count.
 */
const ERR_GROUPS = [
  ['Fibre line, from the OLT', [
    ['ds_fec_uncorr', 'Uncorrectable blocks', 'Data damaged beyond repair on the fibre. If it keeps rising, check the fibre and the signal level.'],
    ['ds_bip_err', 'Blocks with bit errors', 'The line check found a damaged bit. A few are normal.'],
    ['ds_fec_corr', 'Repaired blocks', 'Error correction fixed these, so nothing was lost.'],
  ]],
  ['Router side of the switch', [
    ['host_discards', 'Frames not forwarded', 'Frames from your router that the switch did not pass on. An upload faster than the line takes shows up here.'],
    ['host_drop_events', 'Overload drops', 'The switch ran short of room for frames from your router.'],
    ['host_pause_tx', 'PAUSE sent', 'The stick asked your router to wait a moment.'],
    ['host_pause_rx', 'PAUSE received', 'Your router asked the stick to wait a moment.'],
  ]],
  ['Fibre side of the switch', [
    ['pon_discards', 'Frames not forwarded', 'Often traffic of another service on the line, which is harmless. Fast downloads can add some too.'],
    ['pon_drop_events', 'Overload drops', 'The switch ran short of room for frames from the fibre.'],
  ]],
];
const ERR_KEYS = ERR_GROUPS.flatMap(([, rows]) => rows.map((r) => r[0]));
const ERR_PORT = /^(host|pon)_/;
const ERR_WRAP_FROM = 0xc0000000n;
const ERR_SLACK_S = 30;
/* A read older than this at the press of Count from now is no baseline for it:
   what it counted up to the next read may be from before the press. Two ticks
   and a repeated driver sample fit inside. */
const ERR_BASE_MS = 3500;
let ERR = { read: {}, up: null, at: 0, since: null, all: false, note: '', fec: '', alarms: '' };

const errForget = () => { ERR = { read: {}, up: null, at: 0, since: null, all: false, note: '', fec: '', alarms: '' }; };

function errRead(p) {
  const now = Date.now();
  const vals = {};
  for (const k of ERR_KEYS) {
    try { if (typeof p[k] === 'string') vals[k] = BigInt(p[k].trim()); } catch (e) { /* not a number */ }
  }
  const up = /^\d+$/.test(p.uptime || '') ? Number(p.uptime) : null;
  const startOver = (what) => {
    ERR.note = ERR.since === null ? what + '.'
      : what + ', so the count from ' + errClock(ERR.since.at) + ' was dropped.';
    ERR.since = null;
    ERR.read = {};
  };
  if (up !== null && ERR.up !== null && (up < ERR.up || (now - ERR.at) / 1000 - (up - ERR.up) > ERR_SLACK_S)) startOver('The stick restarted');
  else if (Object.entries(vals).some(([k, v]) => {
    const r = ERR.read[k];
    return r && v < r.v && !(ERR_PORT.test(k) && r.v >= ERR_WRAP_FROM);
  })) startOver('A counter started over');
  if (up !== null) { ERR.up = up; ERR.at = now; }
  ERR.shown = vals;
  ERR.fec = typeof p.ds_fec === 'string' ? p.ds_fec.trim() : '';
  for (const [k, v] of Object.entries(vals)) {
    const r = ERR.read[k];
    if (!r) { ERR.read[k] = { v, at: now, sf: p.ds_superframe, rate: null }; continue; }
    const dt = (now - r.at) / 1000;
    /* The line totals move once per driver sample: two reads of one sample
       would read as nothing and then twice as much. */
    if (dt < 0.5 || (!ERR_PORT.test(k) && dt < 2 && p.ds_superframe !== undefined && p.ds_superframe === r.sf)) {
      r.last = { v, at: now, sf: p.ds_superframe };
      continue;
    }
    const d = v < r.v ? v + 0x100000000n - r.v : v - r.v;
    if (ERR.since !== null && r.at >= ERR.since.at - ERR_BASE_MS) ERR.since.n[k] = (ERR.since.n[k] || 0n) + d;
    ERR.read[k] = { v, at: now, sf: p.ds_superframe, rate: Number(d) / dt };
  }
}

const errClock = (at) => new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
const errRate = (r) => (r === null ? '\u2014' : r === 0 ? '0' : r < 0.1 ? '<0.1' : r < 10 ? r.toFixed(1) : Math.round(r).toLocaleString());

function errPaint() {
  const block = $('#errblock');
  const vals = ERR.shown || {};
  const have = Object.keys(vals).length > 0;
  block.hidden = !have;
  if (!have) return;
  const rows = [];
  let hidden = 0;
  for (const [title, group] of ERR_GROUPS) {
    const body = [];
    for (const [k, name, what] of group) {
      if (vals[k] === undefined) continue;
      if (!ERR.all && vals[k] === 0n) { hidden++; continue; }
      const tr = el('tr');
      tr.dataset.k = k;
      const th = el('th');
      th.setAttribute('scope', 'row');
      th.append(el('span', 'err-name', name), el('span', 'err-what', what));
      tr.append(th, el('td', 'num', vals[k].toLocaleString()),
        el('td', 'num', ERR.since === null ? errRate(ERR.read[k].rate) : (ERR.since.n[k] || 0n).toLocaleString()));
      body.push(tr);
    }
    if (body.length) {
      const head = el('tr', 'err-group');
      head.dataset.k = title;
      const th = el('th', null, title);
      th.setAttribute('colspan', '3');
      head.append(th);
      rows.push(head, ...body);
    }
  }
  const table = $('#errtable');
  table.hidden = !rows.length;
  reconcile($('#errrows'), ...rows);
  const set = (id, text) => { const n = $(id); if (n.textContent !== text) n.textContent = text; n.hidden = !text; };
  set('#errsincehead', ERR.since === null ? 'Per second' : 'Since then');
  set('#errquiet', rows.length ? (hidden ? 'The other counters are zero.' : '') : 'No errors or drops.');
  set('#errfec', ERR.fec === '0' ? 'Error correction (FEC) is off on this line now, so no new FEC blocks are counted.' : '');
  set('#erralarms', ERR.alarms);
  set('#errnote', ERR.note);
  $('#errrate').hidden = ERR.since === null;
  const all = $('#errall');
  all.hidden = !hidden && !ERR.all;
  all.textContent = ERR.all ? 'Hide zero rows' : 'Show all rows';
}

/* The one-second tick. */
function renderErrors(p) {
  errRead(p || {});
  errPaint();
}

/* The signal fail and signal degrade alarms come with the status poll, not
   the tick: the lines diag prints for them, in either spelling. odi-oss clears
   both outside O5, where nothing is measured, so none is not said there. */
function errAlarms(lines, state) {
  const known = lines.map((l) => /\b(SF|SD)\b/.exec(l) && [/\b(SF|SD)\b/.exec(l)[1], !/clear/i.test(l)]).filter(Boolean);
  const up = known.filter((a) => a[1]).map((a) => (a[0] === 'SF' ? 'signal fail (SF)' : 'signal degrade (SD)'));
  ERR.alarms = up.length ? 'Signal alarm raised: ' + up.join(' and ') + '. The fibre line has too many errors.'
    : known.length && (!state || state === 'O5') ? 'Signal quality alarms: none.' : '';
  errPaint();
}

function errCountFromNow() {
  /* A read too close to the one before it moved no rate, but the totals it
     brought are on screen: the count starts from those. */
  for (const r of Object.values(ERR.read)) if (r.last) Object.assign(r, r.last);
  ERR.since = { at: Date.now(), n: {} };
  ERR.note = 'Counting from ' + errClock(ERR.since.at) + '.';
  errPaint();
}
function errShowRate() {
  ERR.since = null;
  ERR.note = '';
  errPaint();
  /* The button just hid itself, and the focus would go with it. */
  $('#errcount').focus();
}
function errShowAll() {
  ERR.all = !ERR.all;
  errPaint();
}
$('#errcount').onclick = errCountFromNow;
$('#errrate').onclick = errShowRate;
$('#errall').onclick = errShowAll;

/* One receive reading between two polls (light.js), with what is worked out from it. */
let LAST_ST = null;
function liveRx(value) {
  meter('#rx', OPTICS.rx, value);
  pathLoss(LAST_ST, value);
}

function renderStatus(raw, chip, st) {
  LAST_ST = st;
  const s = sections(raw);
  $('#raw').textContent = raw;

  const dbm = (key) => {
    const v = num(s['pon get transceiver ' + key], /:\s*(-?\d+\.\d+)/);
    return v === null ? null : Number(v);
  };
  const rx = meter('#rx', OPTICS.rx, dbm('rx-power'));
  const tx = meter('#tx', OPTICS.tx, dbm('tx-power'));
  pathLoss(st, rx.value);
  eqd(st);

  const state = num(s['gpon get onu-state'], /State\((O\d)\)/);
  ladder(state);
  lineUp(state, st);

  const alarms = (s['gpon get alarm-status'] || '').split('\n').filter((l) => /Alarm /.test(l));
  const asserted = alarms.filter((l) => !/clear/i.test(l));
  errAlarms(alarms, state);

  /*
   * Loss of signal costs you more than the fibre. The stick reports RX_LOS on
   * its SFP pins, and most routers and switches take
   * that as "this transceiver has nothing to say" and disable the Ethernet
   * side, so the management page goes with it. That is the single most common
   * "my stick is bricked" report on this hardware, and it is not a fault in
   * the stick: it is the host doing what a plain transceiver would want.
   *
   * Worth saying HERE, while the page is still reachable, because the moment
   * it applies is the moment you cannot read it.
   */
  const los = $('#losnote');
  const lost = asserted.some((l) => /\bLO[SF]\b/i.test(l));
  los.hidden = !lost;
  los.classList.toggle('bad', lost);
  if (lost) {
    los.textContent = LOS_NOTE;
  }
  const stat = (k, v, cls) => [el('dt', null, k), el('dd', cls || null, v)];
  const temp = num(s['pon get transceiver temperature'], /:\s*(-?\d+\.\d+)/);
  const volt = num(s['pon get transceiver voltage'], /:\s*(-?\d+\.\d+)/);
  const bias = num(s['pon get transceiver bias-current'], /:\s*(-?\d+\.\d+)/);
  const envRows = [
    ...stat('Temperature', temp === null ? '\u2014' : signed(Number(temp), 1) + ' \u00b0C', 'num'),
    ...stat('Supply', volt === null ? '\u2014' : Number(volt).toFixed(2) + ' V', 'num'),
    ...stat('Bias current', bias === null ? '\u2014' : Number(bias).toFixed(1) + ' mA', 'num'),
    ...stat('Alarms',
      !alarms.length ? '\u2014' : asserted.length ? asserted.length + ' asserted' : 'All clear',
      asserted.length ? 'bad' : (alarms.length ? 'ok' : '')),
  ];
  /* The SoC is the stick, not the optics module, so it is not in the
     transceiver rows beside its alarms. */
  const up = upFor(st && st.uptime);
  const prev = prevBoot(st && st.prev_boot);
  $('#stickblock').hidden = !chip && up === null && !prev;
  const prevRow = [];
  if (prev) {
    const [k, v] = stat('Last restart', prev[0], prev[1]);
    v.title = st.prev_boot;
    prevRow.push(k, v);
  }
  reconcile($('#stick'),
    ...(up !== null ? stat('Uptime', up, 'num') : []),
    ...prevRow,
    ...(chip ? stat('Chip temperature (SoC)', ...chipRow(chip)) : []));
  chipBar(chip);
  /* Home: the same reading, and the few facts beside it. */
  homeAlarms(asserted);
  meter('#home-rx', HOME_RX, rx.value);
  const txOff = tx.verdict === 'bad';
  homeStick({
    tx: tx.value === null ? ['No reading'] : [signed(tx.value, 2) + ' dBm' + (txOff ? ', out of range' : ''), txOff ? 'bad' : 'num'],
    chip: chip ? chipRow(chip) : null, up, lost: lost ? LOS_NOTE : '',
  });
  if (asserted.length) {
    envRows.push(el('dt', null, 'Asserted'),
      el('dd', 'bad', asserted.map((l) => l.replace(/\s*Alarm\s*:.*$/i, '').trim()).join(', ')));
  }
  /* Laid over the rows on screen rather than rebuilt (reconcile in dom.js). */
  reconcile($('#env'), ...envRows);

  /* The header pill: the two facts that say the line is up, on every view. */
  const pill = $('#linepill');
  pill.hidden = false;
  reconcile(pill, el('i', 'dot'), el('span', null, state || 'No state'),
    ...(rx.value !== null ? [el('span', 'num', signed(rx.value, 1) + ' dBm')] : []));
  RX_MARK = rx.verdict;
  ONU_STATE = state;
  paintPill();

  renderFlow(s['mib dump counter port all'] || '');
  renderPon(st, state);

  renderOverview({
    rx, tx, state, los: lost, chip, gpon: gponVerdict(state),
    temp: temp === null ? null : Number(temp),
    st: { ...(st || {}), raw_counters: s['mib dump counter port all'] || '' },
  });
}

/*
 * Figures that stopped arriving. The status poll asks every 15 s. A poll that
 * fails, or no good answer for two polls in a row (a poll that hangs), marks
 * the figures on screen old rather than leaving them in their colours: a
 * stick that stopped answering otherwise keeps reading green, O5 and
 * "In window" for as long as the tab is open, with "Failed to fetch" the only
 * sign, and that line is easy to read past. Old figures show in four places
 * at once, so nobody takes them for live ones:
 *
 *   - a red bar in the sticky header, on every view, says since when;
 *   - the header pill reads "No answer" instead of the state and the level;
 *   - data-stale on the root greys and dims the Status view and stops the
 *     fibre line (style.css);
 *   - the tab title starts with "No answer", for a tab in the background.
 *
 * The bar is a role="status" region that stays in the page, empty while the
 * figures are fresh (style.css takes it out of the layout then), so a screen
 * reader announces the text when it is set. Its spoken part names a clock
 * time and is set once per outage; the running age beside it is
 * aria-hidden, so the checks every 5 s do not speak again.
 *
 * The age is measured on a monotonic clock (`now`, performance.now() in the
 * page), so a wall clock set back during an outage does not keep old figures
 * green; the wall clock (`wall`) is only what the bar prints. Before the
 * first good answer nothing is on screen to mark.
 */
const STALE_MS = 35000;
const UNREACHED = 'Check that the stick has power and that this computer can reach it.';
let LAST_OK = null;
let LAST_WALL = 0;
/* The tab title without the No answer prefix. config.js sets it from the
   device name through setTitle; until then the first outage takes the title
   index.html gave. */
let TITLE = null;
let AGE = null;   /* the running age in the bar, aria-hidden */
function ago(ms) {
  const m = Math.floor(ms / 60000);
  if (m < 1) return 'under a minute ago';
  return m < 60 ? `${m} min ago` : `${Math.floor(m / 60)} h ${m % 60} min ago`;
}
function paintStale(old, now) {
  const root = document.documentElement.dataset;
  const note = $('#stalenote');
  const pill = $('#linepill');
  if (!old) {
    if (!root.stale) return;
    delete root.stale;
    note.textContent = '';
    if (TITLE !== null) document.title = TITLE;
    return;
  }
  const age = `Last answer ${ago(now - LAST_OK)}.`;
  if (root.stale) {
    if (AGE && AGE.textContent !== age) AGE.textContent = age;
    return;
  }
  root.stale = '1';
  const t = new Date(LAST_WALL).toLocaleTimeString();
  AGE = el('span', null, age);
  AGE.setAttribute('aria-hidden', 'true');
  note.textContent = '';
  note.append(el('strong', null, 'Not live.'),
    document.createTextNode(` The stick has not answered since ${t}. `
      + 'The figures on this page are from then. '), AGE);
  /* The next good answer draws the pill and the answer again. No words from
     the headline: the bar above has just said it. */
  $('#lc-head').setAttribute('aria-live', 'off');
  /* What to do about a fault stays: a router can drop this port with the light. */
  if (/good/.test($('#answer').className)) {
    $('#lc-finding').textContent = '';
    homeLine(UNREACHED);
  }
  $('#home-head').setAttribute('aria-live', 'off');
  paintHead('warn', 'No answer from the stick');
  /* Said of the silence, not of the line: the next answer is drawn without it. */
  HEADLINE = null;
  renderRouterSay('', null);
  pill.className = 'linepill stale';
  reconcile(pill, el('i', 'dot'), el('span', null, 'No answer'));
  pill.title = 'No answer to the status poll since ' + t;
  if (TITLE === null) TITLE = document.title;
  document.title = 'No answer \u00b7 ' + TITLE;
}
/* The title the page shows, with the No answer prefix while the figures are
   old. The one writer of document.title besides paintStale. */
function setTitle(base) {
  TITLE = base;
  document.title = document.documentElement.dataset.stale ? 'No answer \u00b7 ' + base : base;
}
/* A good /api/status answer was drawn at `now` (monotonic ms). */
function markFresh(now, wall = Date.now()) {
  LAST_OK = now;
  LAST_WALL = wall;
  paintStale(false);
}
/*
 * A request that holds confd for a long time on purpose (the diagnostics
 * bundle, tools.js) pauses the polls and stops the clock: confd answers nothing
 * else meanwhile, so a missed answer is expected, not an outage. While held, a
 * failed poll marks nothing and the checks only report what is already shown.
 * On release the held time is taken off the age of the last answer, so the
 * pause alone never turns the figures grey, and a real outage that began
 * before the hold still shows. `now` is the monotonic clock, as above.
 */
let HELD_AT = null;
function holdLive(on, now) {
  if (on) {
    if (HELD_AT === null) HELD_AT = now;
    return;
  }
  if (HELD_AT === null) return;
  /* Only an answer from before the hold is shifted: one that landed during it
     (a poll that was out when the build began) is already on the new clock, and
     shifting it would put LAST_OK in the future and blind checkStale. */
  if (LAST_OK !== null && LAST_OK < HELD_AT && !document.documentElement.dataset.stale) LAST_OK += now - HELD_AT;
  HELD_AT = null;
}
/* The status poll got no usable answer at `now`: the figures are old now. */
function markFailed(now) {
  if (HELD_AT !== null) return;
  if (LAST_OK !== null) paintStale(true, now);
  /* No answer since the page was opened: no old figures, but no line being read either. */
  else {
    paintHead('warn', 'No answer from the stick');
    homeLine(UNREACHED);
    homeRouter('', null);
    meter('#home-rx', HOME_RX, null);
    HEADLINE = null;
  }
}
/* Cheap, no request: true while the figures are old. */
function checkStale(now) {
  if (HELD_AT !== null) return !!document.documentElement.dataset.stale;
  const old = LAST_OK !== null && (!!document.documentElement.dataset.stale || now - LAST_OK > STALE_MS);
  if (old) paintStale(true, now);
  return old;
}

/*
 * What the page reads off one /api/status answer, for the setup wizard: the ONU
 * state, whether LOS or LOF is asserted (the same test renderStatus uses for
 * the loss-of-signal note), and the receive power, null when diag gave no
 * reading. Pure, so make check can drive it with a raw answer.
 */
function lineFacts(raw) {
  const s = sections(raw || '');
  const v = num(s['pon get transceiver rx-power'], /:\s*(-?\d+\.\d+)/);
  const alarms = (s['gpon get alarm-status'] || '').split('\n').filter((l) => /Alarm /.test(l));
  return {
    state: num(s['gpon get onu-state'], /State\((O\d)\)/),
    los: alarms.some((l) => !/clear/i.test(l) && /\bLO[SF]\b/i.test(l)),
    rx: v === null ? null : Number(v),
  };
}

/* The pages a finding links to, by location hash. */
const PAGES = {
  'config/line': 'Config, Line',
  'config/vlan': 'Config, VLAN',
  'config/identity': 'Config, ONU identity',
  'system/logs': 'System, Logs & tools',
};

/* The last answer, for the bug report the bundle offers (tools.js). */
let checked = null;
const lastCheck = () => checked;

/*
 * The link check (linkcheck.js): one row per stage with its evidence under the
 * ladder, and the finding of the first stage that failed on top of the view.
 * r is linkCheck()'s answer, or null to hide both.
 */
const MARKS = { ok: '\u2713', fail: '\u2717', wait: '\u2026', unknown: '?' };
function renderLinkCheck(r) {
  checked = r;
  const box = $('#linkcheck');
  if (!box) return;
  box.hidden = $('#answer').hidden = !r;
  /* The finding says the same as the note under the ladder, and more exactly
     (O5 alone does not say that the line carries traffic):
     show one of the two. */
  $('#statenote').hidden = !!r;
  if (!r) return;
  const ol = $('#lc-stages');
  ol.textContent = '';
  for (const s of r.stages) {
    const li = el('li', s.status);
    li.append(el('span', 'mark', MARKS[s.status] || ''), el('span', null, s.name), el('span', 'ev', s.evidence));
    li.title = s.status === 'unknown' ? 'This image does not report what this stage needs.' : '';
    ol.append(li);
    if (s.pw) {
      const sub = el('li', 'sub');
      sub.append(el('span', 'mark'), el('span', null, 'PLOAM password'), el('span', 'ev', s.pw));
      ol.append(sub);
    }
  }
  /* Said again from here on, after a time without an answer. */
  $('#lc-head').setAttribute('aria-live', 'polite');
  paintAnswer(r.finding);
}

/*
 * The top of the Status view: the headline, what it means, what was seen and
 * what to do. The headline is a live region and is written only when it
 * changes, so a screen reader says it once for each state, not with each poll.
 */
function paintHead(cls, head) {
  HEADLINE = { cls, head };
  $('#answer').className = 'answer ' + cls;
  const h = $('#lc-head');
  if (h.textContent !== head) h.textContent = head;
  homeHead(cls, head);
  paintPill();
}

/*
 * The colour and the tooltip of the header pill, decided here only: those of
 * the headline, and neutral until the first one. One thing it adds: the
 * headline speaks of the light only outside the window, so a good line with a
 * receive level the meter marks (RX_MARK) is yellow here, on every view.
 */
const PILL = { good: 'ok', warn: 'warn', bad: 'bad' };
let HEADLINE = null;
let RX_MARK = 'none';    /* the verdict of the receive meter at the last poll */
const RX_SAID = { warn: 'near the edge of the window', bad: 'outside the window' };
function paintPill() {
  const pill = $('#linepill');
  let cls = HEADLINE ? PILL[HEADLINE.cls] : '';
  let also = '';
  if (cls === 'ok' && RX_SAID[RX_MARK]) {
    cls = 'warn';
    also = ', receive level ' + RX_SAID[RX_MARK];
  }
  pill.className = 'linepill' + (cls ? ' ' + cls : '');
  pill.title = HEADLINE ? HEADLINE.head + also + '. See Status.' : '';
  const dot = $('#overview .ov-gpon .dot');
  if (dot) dot.className = 'dot ' + gponVerdict(ONU_STATE);
}

/* The GPON dot of the drawing: green in O5. Outside O5 it has the colour of
   the headline, as the pill, so a normal registration is not red. */
let ONU_STATE = null;
function gponVerdict(state) {
  if (!state) return 'none';
  if (state === 'O5') return 'ok';
  return HEADLINE ? PILL[HEADLINE.cls] : 'none';
}
function paintAnswer(finding) {
  const { cls, head, what, todo, links, seen } = finding;
  /* Said again from here on, after a time without an answer. */
  $('#home-head').setAttribute('aria-live', 'polite');
  paintHead(cls, head);
  homeFinding(finding);
  /* A fault is when someone asks for help: point at the bundle there. */
  $('#lc-help').hidden = cls !== 'bad';
  const note = $('#lc-finding');
  const parts = what ? [el('p', null, what)] : [];
  if (seen) parts.push(el('p', 'help', 'Seen: ' + seen + '.'));
  if (todo) {
    const p = el('p', 'todo', todo + ' ');
    for (const k of links) {
      const a = el('a', null, 'Open ' + PAGES[k.replace(/\/[A-Z].*/, '')]);
      a.href = '#' + k;
      a.dataset.k = k;
      p.append(a, ' ');
    }
    parts.push(p);
  }
  note.className = 'state-note ' + cls;
  /* Not rebuilt on each poll, so a link keeps the keyboard focus. */
  reconcile(note, ...parts);
}

/* What to set on the router (lanes.js routerSay), '' for nothing to say. */
function renderRouterSay(text, up) {
  homeRouter(text, up);
  const p = $('#routersay');
  p.hidden = !text;
  if (!text) return;
  const a = el('a', 'whole', 'See the services');
  a.href = '#omci/services';
  reconcile(p, el('b', null, 'On your router: '), document.createTextNode(text + ' '), a);
}

export { lastDrop, renderRouterSay, PAGES, lastCheck, markFresh, markFailed, checkStale, holdLive, setTitle, STALE_MS, renderStatus, renderLinkCheck, renderPon, sections, upFor, prevBoot, lineFacts, ponLoad, pathLoss, eqd, renderErrors, errForget, errCountFromNow, errShowRate, errShowAll, OPTICS, STATES, drawLadder, tight, signed, liveRx };
