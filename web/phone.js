/*
 * The phone lines the OLT provisioned, read from `omcicli voip`.
 *
 * The stick has no phone socket, places no call and registers nothing: this
 * page shows what the OLT told it a line should be, so the SIP client of the
 * router behind the stick can be set up with the same values. The line status
 * is the stick's own ("config done"), never "registered".
 *
 * The first read is the masked view: number, name and login are shortened and
 * the password is only said to be set. "Show secrets" asks for the admin
 * password again and calls POST /api/voip/secrets; what comes back is kept in
 * memory for this page only, drawn in place of the masked values, and thrown
 * away by "Hide" or by leaving the tab.
 */

import { errorText, trText, setText } from './i18n.js';
import { $, el, get, send } from './dom.js';
import { S } from './state.js';

/* One `omcicli voip` output -> [{ head, rows: [[label, value]], status }].
   Permissive: a line it does not know is kept as text, not dropped. */
function parseVoip(text) {
  const lines = String(text || '').split('\n').map((l) => l.replace(/\r$/, ''));
  const ports = [];
  let cur = null;
  let none = false;

  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    if (line === 'no voice provisioned') { none = true; continue; }
    let m = /^port (0x[0-9a-f]+) \(voice CTP (0x[0-9a-f]+)\)$/.exec(line);
    if (m) { cur = { head: trText('phone.phonePort')`Phone port ${m[1]}`, rows: [] }; ports.push(cur); continue; }
    if (line === 'no port') { cur = { head: trText('phone.sipUserNotOnA')`SIP user not on a phone port`, rows: [] }; ports.push(cur); continue; }
    if (!cur) continue;
    const add = (k, v) => cur.rows.push([k, v]);

    if ((m = /^sip user (0x[0-9a-f]+): aor (.*), display name (.*)$/.exec(line))) {
      add(trText('phone.sipUser')`SIP user`, m[2]); add(trText('phone.displayName')`Display name`, m[3]);
    } else if (/^sip user -$/.test(line)) {
      add(trText('phone.sipUser')`SIP user`, trText('phone.noneProvisioned')`none provisioned`);
    } else if ((m = /^sip user login (0x[0-9a-f]+): username (.*?), (password .*), realm (.*)$/.exec(line))) {
      add(trText('phone.loginName')`Login name`, m[2]);
      add(trText('phone.password')`Password`, m[3].replace(/^password /, ''));
      add(trText('phone.realm')`Realm`, m[4]);
    } else if ((m = /^(proxy|outbound proxy|registrar) (.*)$/.exec(line))) {
      add(m[1][0].toUpperCase() + m[1].slice(1), m[2]);
    } else if ((m = /^port (\d+\/\w+|\d+\/\?)$/.exec(line))) {
      add(trText('phone.sipPort')`SIP port`, m[1]);
    } else if ((m = /^dns (.*)$/.exec(line))) {
      add('DNS', m[1]);
    } else if ((m = /^expiry (\d+) s$/.exec(line))) {
      add(trText('phone.registrationExpiry')`Registration expiry`, m[1] + ' s');
    } else if ((m = /^media profile 0x[0-9a-f]+: codecs (.*), dtmf (.*)$/.exec(line))) {
      add(trText('phone.codecs')`Codecs`, m[1]); add('DTMF', m[2]);
    } else if ((m = /^rtp ports (\d+-\d+) dscp (\d+)$/.exec(line))) {
      add(trText('phone.rtpPorts')`RTP ports`, trText('phone.dscp')`${m[1]}, DSCP ${m[2]}`);
    } else if ((m = /^voice vlan (.*)$/.exec(line))) {
      add(trText('phone.voiceVlan')`Voice VLAN`, m[1].replace(/^: /, ''));
    } else if ((m = /^line status (.*)$/.exec(line))) {
      cur.status = m[1];
    } else if (!/^(sip agent|host part|voice service profile)\b/.test(line)) {
      add(trText('config.other')`Other`, line);
    }
  }
  return { ports, none };
}

let secretText = null;   /* the --secrets output, while it is shown */
let lastMasked = '';

function drawLines(host, text) {
  const { ports, none } = parseVoip(text);

  host.textContent = '';
  if (none || !ports.length) {
    host.append(el('p', 'me-state', trText('phone.noVoiceProvisioned')`No voice provisioned`),
      el('p', 'hint', trText('phone.phonePortsAreOnBut')`Phone ports are on, but the OLT has not provisioned a SIP line on them. Many OLTs offer no voice at all; nothing is wrong with the stick.`));
    return;
  }
  for (const p of ports) {
    const card = el('section', 'me-card');
    card.append(el('h3', '', p.head));
    card.append(el('p', 'me-state', p.status ? trText('phone.lineStatus')`Line status: ${p.status}` : trText('phone.lineStatusNotReported')`Line status: not reported`));
    const kv = el('dl', 'kv');
    for (const [k, v] of p.rows) kv.append(el('dt', '', k), el('dd', '', v));
    card.append(kv);
    host.append(card);
  }
}

function setSecretUi(open) {
  $('#phone-ask').hidden = !open;
  if (open) $('#phone-pass').focus();
}

async function showSecrets() {
  const input = $('#phone-pass');
  const out = $('#phone-msg');

  out.textContent = '';
  let r, j = {};
  try {
    r = await send('/api/voip/secrets', {
      method: 'POST',
      cache: 'no-store',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'password=' + encodeURIComponent(input.value),
    });
    try { j = await r.json(); } catch (e) { /* not JSON */ }
  } catch (e) {
    setText(out, trText('phone.couldNotReachTheStick')`Could not reach the stick.`);
    return;
  }
  input.value = '';
  if (!r.ok) {
    setText(out, j.error || (trText('phone.refusedHttp')`Refused (HTTP ${r.status}).`));
    return;
  }
  if (!j.ok) {
    setText(out, j.error || trText('phone.omcicliDidNotAnswer')`omcicli did not answer.`);
    return;
  }
  secretText = j.raw;
  setSecretUi(false);
  setText($('#phone-secrets'), trText('phone.hideSecrets')`Hide secrets`);
  drawLines($('#phone-lines'), secretText);
  /* This tab is the only holder; do not keep it past a change of page. */
  $('#phone-lines').dataset.secrets = '1';
}

function hideSecrets() {
  const shown = secretText !== null;

  secretText = null;
  setText($('#phone-secrets'), trText('omci.showSecrets')`Show secrets`);
  setSecretUi(false);
  $('#phone-msg').textContent = '';
  $('#phone-pass').value = '';
  if (shown) {
    delete $('#phone-lines').dataset.secrets;
    drawLines($('#phone-lines'), lastMasked);
  }
}

/* What the router last said about its SIP client, per port, and how old that
   is. Only a state word and an age: the stick never holds a number or a
   password for this. The OLT is told it only while the key is on and it is
   fresh (the daemon's ttl); the card says which of those it is. */
const REPORT_LABEL = {
  none: trText('phone.notRegistered')`not registered`, registered: trText('phone.registered')`registered`, in_session: trText('phone.inSession')`in session`,
  failed_icmp: trText('phone.registrationFailedIcmpError')`registration failed (ICMP error)`, failed_tcp: trText('phone.registrationFailedTcpError')`registration failed (TCP error)`,
  failed_auth: trText('phone.registrationFailedAuthentication')`registration failed (authentication)`, failed_timeout: trText('phone.registrationFailedTimeout')`registration failed (timeout)`,
  failed_server: trText('phone.registrationFailedServerFailCode')`registration failed (server fail code)`, failed_invite_icmp: trText('phone.inviteFailedIcmpError')`invite failed (ICMP error)`,
  failed_invite_tcp: trText('phone.inviteFailedTcpError')`invite failed (TCP error)`, failed_invite_auth: trText('phone.inviteFailedAuthentication')`invite failed (authentication)`,
  failed_invite_timeout: trText('phone.inviteFailedTimeout')`invite failed (timeout)`, failed_invite_server: trText('phone.inviteFailedServerFailCode')`invite failed (server fail code)`,
};

function drawReport(host, d) {
  const on = String(S.VALUES.OMCI_VOIP_LINE_REPORT || '0') === '1';
  const ports = (d && d.ok && d.ports) || [];
  const ttl = (d && d.ttl) || 300;
  const card = el('section', 'me-card');

  host.textContent = '';
  card.append(el('h3', '', trText('phone.routerReport')`Router report`));
  if (!ports.length) {
    card.append(el('p', 'me-state', trText('phone.noReportFromTheRouter')`No report from the router`));
  } else {
    for (const p of ports) {
      const stale = p.age > ttl;
      card.append(el('p', 'me-state', trText('phone.portSAgo')`Port ${p.port}: ${REPORT_LABEL[p.state] || String(p.state).replace(/_/g, ' ')}, ${p.age} s ago${stale ? trText('phone.tooOldIgnored')` (too old, ignored)` : ''}`));
    }
  }
  const hint = el('p', 'hint', on
    ? trText('phone.theOltReadsTheRouter')`The OLT reads the router's state as the line status while a report is under ${ttl} s old; otherwise "config done".`
    : trText('phone.theOltIsToldConfig')`The OLT is told "config done". To let the router's state through, have the router post its state (docs/API.md, POST /api/voip/status) and turn on `);
  if (!on) {
    const a = el('a', null, trText('phone.routerReportedSipLineStatus')`Router-reported SIP line status`);
    a.href = '#config/OMCI_VOIP_LINE_REPORT';
    hint.append(a, document.createTextNode('.'));
  }
  card.append(hint);
  host.append(card);
}

const portsOn = () => ['1', '2'].includes(String(S.VALUES.OMCI_POTS_PORTS || '0'));

async function renderPhone() {
  const off = $('#phone-off');
  const lines = $('#phone-lines');
  const tools = $('#phone-tools');

  hideSecrets();
  lastMasked = '';
  $('#phone-report').textContent = '';
  if (!portsOn()) {
    off.hidden = false;
    tools.hidden = true;
    lines.textContent = '';
    return;
  }
  off.hidden = true;
  tools.hidden = false;
  lines.textContent = '';
  lines.append(el('p', 'me-state', trText('delivery.reading')`Reading…`));
  let d;
  try {
    d = await get('/api/voip');
  } catch (e) {
    lines.textContent = '';
    lines.append(el('p', 'me-state', trText('phone.couldNotRead')`Could not read`), el('p', 'hint', errorText(e)));
    return;
  }
  if (!d.ok) {
    lines.textContent = '';
    lines.append(el('p', 'me-state', trText('phone.couldNotRead')`Could not read`),
      el('p', 'hint', trText('phone.thisImageMayPredateThe')`${d.error || trText('phone.omcicliFailed')`omcicli failed`}. This image may predate the phone view.`));
    return;
  }
  lastMasked = d.raw;
  drawLines(lines, lastMasked);
  let r = null;
  try { r = await get('/api/voip/status'); } catch (e) { /* an older confd has no such route */ }
  drawReport($('#phone-report'), r);
}

function wirePhone() {
  $('#phone-reload').onclick = () => renderPhone();
  $('#phone-secrets').onclick = () => (secretText !== null ? hideSecrets() : setSecretUi($('#phone-ask').hidden));
  $('#phone-show').onclick = showSecrets;
  $('#phone-pass').addEventListener('keydown', (e) => { if (e.key === 'Enter') showSecrets(); });
}

export { parseVoip, renderPhone, wirePhone, hideSecrets };
