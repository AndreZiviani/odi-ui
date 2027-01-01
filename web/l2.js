/*
 * The switch's learned MAC addresses.
 *
 * The Forwarding counters above say whether frames cross. This says which side
 * each address was learned on, which is the difference between "the stick is
 * passing traffic" and "something is talking to the stick". A host that only
 * ever appears on port 0 is talking to the LAN side and never reaching the
 * fibre.
 *
 * Parsed by finding MAC-shaped lines and splitting on whitespace against the
 * header above them, rather than by column position. diag prints this table in
 * several widths -- the stock binary has four different header lines,
 * depending on which variant of the lookup you ask for, and odi-oss prints one
 * table under a single header of its own -- and a positional parse would
 * silently mis-label the columns for any of them.
 *
 * odi-oss rows carry two more columns, Type (uc, mc) and Ports (the member
 * mask of a multicast group). A multicast row was not learned anywhere: it is
 * shown with its members instead of a source port.
 */

import { errorText, ending, trText, setText } from './i18n.js';
import { $, el, get } from './dom.js';

const MAC = /^([0-9A-Fa-f]{2}:){5}[0-9A-Fa-f]{2}$/;

/*
 * Port numbers come from the same switch the Forwarding section reads: port 2
 * faces the fibre, port 0 faces the SFP host. Named rather than numbered
 * because "learned on 2" means nothing to a reader and "fibre" means
 * everything.
 */
const PORTS = { 0: 'host', 2: trText('l2.fibre')`fibre`, 3: 'CPU' };

function portName(p) {
  return PORTS[p] ? trText('l2.port')`${PORTS[p]} (port ${p})` : trText('l2.portMore')`port ${p}`;
}

/* "0x5" -> "host (port 0), fibre (port 2)". */
function members(mask) {
  const m = parseInt(mask, 16);
  if (!Number.isFinite(m)) return mask;
  const out = [];
  for (let p = 0; p < 4; p++) if (m & (1 << p)) out.push(portName(p));
  return out.length ? out.join(', ') : trText('l2.noPorts')`no ports`;
}

function parseL2(text) {
  const lines = String(text || '').split('\n');
  const rows = [];
  let header = null;

  for (const raw of lines) {
    const line = raw.replace(/\r$/, '').trim();

    if (!line) continue;
    if (/^MACAddress\b/.test(line)) { header = line.split(/\s+/); continue; }

    const fields = line.split(/\s+/);
    if (!MAC.test(fields[0])) continue;

    const row = {};
    /* Zip against whichever header was most recently seen. A row with more
       fields than its header keeps the extras under their index, so nothing is
       dropped just because this variant was not anticipated. */
    fields.forEach((v, i) => { row[(header && header[i]) || String(i)] = v; });
    rows.push(row);
  }
  return rows;
}

async function renderL2() {
  const host = $('#l2');

  setText(host, trText('delivery.reading')`Reading…`);
  let d;
  try { d = await get('/api/l2'); } catch (e) { setText(host, errorText(e)); return; }
  host.textContent = '';

  if (d.error) { host.append(el('p', 'me-note bad', d.error)); return; }

  const rows = parseL2(d.raw);
  const groups = rows.filter((r) => r.Type === 'mc').length;
  if (!rows.length) {
    host.append(el('p', 'hint', trText('l2.theSwitchHasNotLearned')`The switch has not learned any addresses. On a stick carrying traffic that is a finding in itself.`));
  } else {
    const t = el('table', 'data');
    const head = el('tr');
    for (const h of [trText('l2.macAddress')`MAC address`, trText('l2.learnedOn')`Learned on`, 'VLAN', trText('l2.age')`Age`, trText('l2.state')`State`])
      head.append(el('th', null, h));
    t.append(head);

    for (const r of rows) {
      const tr = el('tr');
      const spa = r.Spa;

      tr.append(el('td', 'mono', r.MACAddress));
      if (r.Type === 'mc')
        tr.append(el('td', null, trText('l2.group')`group: ${members(r.Ports)}`));
      else
        tr.append(el('td', null, spa === undefined || spa === '-' ? '—' : portName(spa)));
      tr.append(el('td', 'mono', r.Vid ?? '—'));
      tr.append(el('td', 'mono', r.Age ?? '—'));
      tr.append(el('td', null, r.State ?? '—'));
      t.append(tr);
    }
    const wrap = el('div', 'tablewrap');
    wrap.append(t);
    host.append(wrap);
    const learned = rows.length - groups;
    host.append(el('p', 'hint', trText('l2.addressLearnedAddressesSeenOnly')`${learned} address${ending(learned === 1 ? '' : 'es')} learned${groups ? trText('l2.multicastGroup')`, ${groups} multicast group${ending(groups === 1 ? '' : 's')}` : ''}. Addresses seen only on the host side never reached the fibre.`));
  }

  if (d.truncated)
    host.append(el('p', 'me-note bad', trText('l2.theTableWasLongerThan')`The table was longer than the daemon will hold; this is the start of it.`));

  const det = el('details');
  det.append(el('summary', '', trText('l2.rawOutput')`Raw output`));
  det.append(el('pre', '', d.raw || trText('l2.noOutput')`(no output)`));
  host.append(det);
}

export { parseL2, members, renderL2 };
