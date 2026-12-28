/*
 * What the OLT actually built on this ONU, in plain language.
 *
 * The config page shows what we ASKED for. This one shows what the line
 * BUILT -- and when those disagree, the line is right. Nearly every "state is
 * O5 but nothing passes" report on this hardware is settled by two of these
 * tables, so they get sentences rather than a hex dump; the dump is one tab
 * over.
 *
 * The rule this page is written to: never invent a meaning. Where an attribute
 * has an unambiguous reading -- a VLAN id is a VLAN id -- it is spelled out.
 * Where it does not, the value is shown as it came and the reader is pointed at
 * the raw view, because a confident wrong explanation of a MIB attribute is
 * worse than no explanation at all. That is why there is no table of
 * forwarding-operation codes here: the VIDs in the filter answer the question
 * people actually ask, and the operation byte is shown unread.
 */

import { $, el, get } from './dom.js';
import { fetchMe, fetchOmci, attr, unavailable } from './omci.js';

/*
 * The seven tables worth a sentence, in the order someone diagnosing a dead link
 * would want them. Class ids, not names: the number form is the one seen
 * working on this firmware in the field. Each card prints the table name that
 * came back, so asking for the wrong id shows up as a wrong name rather than a
 * mislabelled card.
 */
const CARDS = [
  { me: '7',   title: 'Software version the OLT sees',  render: renderSwImage, onu: true },
  { me: '131', title: 'The OLT at the other end',       render: renderOlt, onu: true },
  { me: '84',  title: 'VLANs this line allows',         render: renderVlanFilter },
  { me: '171', title: 'VLAN translation',               render: renderExtVlan },
  { me: '47',  title: 'How this line is bridged',       render: renderBridge },
  { me: '262', title: 'Upstream containers (T-CONT)',   render: renderIds, onu: true,
    key: 'AllocID', what: 'allocation id', unassigned: [255, 65535] },
  { me: '268', title: 'GEM ports',                      render: renderIds, key: 'PortID', what: 'GEM port id' },
];
/*
 * `onu: true` marks the entities the ONU creates for itself at MIB reset
 * (G.988): a software image, the OLT-G, the T-CONTs. An empty read of one of
 * those is never a fact about the line -- they always exist -- so it is shown
 * as a read that came back incomplete, not as "none". odi-oss omcid has
 * answered `0 rows` for them, and the page used to relay that as the OLT
 * having created nothing.
 */

/* `PRI 8,VID 35, TPID 0, EthType 0x00` -> { PRI: '8', VID: '35', ... } */
function fields(v) {
  const out = {};
  for (const part of String(v || '').split(',')) {
    const m = /^\s*(\S+)\s+(\S+)\s*$/.exec(part);
    if (m) out[m[1]] = m[2];
  }
  return out;
}

/*
 * One row of ME 171 (G.988 9.3.13), read the way the stick applies it; the
 * values are those of odi-oss src/omci/extvlan.h.
 *
 * Filter side: the two priorities say which frames a row is for. An outer
 * priority of 15 means the row is not for double-tagged frames, an inner one
 * of 15 that it is for untagged frames, and 14 marks the default row for that
 * tag count (frames no other row of that count matched). 8 is "any priority"
 * and a VID of 4096 "any VLAN": a VID is 12 bits and a priority 3, so neither
 * can be a real value, and reading them as one is how a row for untagged
 * frames got described as a row for "VLAN 4096".
 *
 * Treatment side: RemoveTags 3 is not a count, it discards the frame. A
 * priority of 15 adds no tag; 8 and 9 copy the priority of the received inner
 * or outer tag, 10 derives it from DSCP. A VID of 4096 or 4097 copies the VID
 * of the received inner or outer tag. Two added tags: the outer is outermost.
 */
const ETHERTYPES = { 1: 'IPv4', 2: 'PPPoE', 3: 'ARP', 4: 'IPv6', 5: '802.1X' };

const num = (v) => (v === undefined || v === '' ? NaN : Number(v));
/* A VID a filter names, or null for "any". */
const vidOf = (f) => (num(f.VID) >= 0 && num(f.VID) <= 4094 ? String(num(f.VID)) : null);

function tagText(f, any) {
  const vid = vidOf(f);
  const pri = num(f.PRI);
  return (vid === null ? any : 'VLAN ' + vid) + (pri >= 0 && pri <= 7 ? ' priority ' + pri : '');
}

/* Which received frames a row is for, and how many tags they carry; null for
   a combination of the two priorities this page does not read. */
function ruleMatch(r) {
  const fo = r['filter outer'] || {};
  const fi = r['filter inner'] || {};
  const op = num(fo.PRI);
  const ip = num(fi.PRI);
  let m;

  if (op === 15 && ip === 15) m = { what: 'untagged', tags: 0 };
  else if (op === 15 && ip === 14) m = { what: 'other tagged', tags: 1 };
  else if (op === 15 && ip >= 0 && ip <= 8)
    m = { what: ip === 8 && !vidOf(fi) ? 'any tagged' : tagText(fi, 'any VLAN'), tags: 1, vid: vidOf(fi) };
  else if (op === 14 && ip === 14) m = { what: 'other double-tagged', tags: 2 };
  else if (op >= 0 && op <= 8 && ip >= 0 && ip <= 8)
    m = { what: op === 8 && ip === 8 && !vidOf(fo) && !vidOf(fi) ? 'any double-tagged'
            : tagText(fo, 'any VLAN') + ' outside ' + tagText(fi, 'any VLAN'), tags: 2 };
  else return null;

  const et = num(fi.EthType);
  if (et > 0) m.what += ' (' + (ETHERTYPES[et] || 'ethertype code ' + et) + ')';
  return m;
}

/* The tag a treatment half adds, or null when it adds none. */
function addedTag(t, fo, fi) {
  if (!(num(t.PRI) >= 0 && num(t.PRI) <= 10)) return null;
  const v = num(t.VID);
  const vid = v === 4096 ? vidOf(fi) : v === 4097 ? vidOf(fo) : v >= 0 && v <= 4094 ? String(v) : null;
  return vid === null ? 'a copy of its VLAN' : 'VLAN ' + vid;
}

function priNote(t) {
  const p = num(t.PRI);
  return p >= 0 && p <= 7 ? 'priority ' + p : p === 10 ? 'priority from DSCP' : '';
}

/* What happens to the frames a row matched: { text, pri, to } where `to` is
   the one VID a single-tagged frame leaves with, when that is all it does. */
function ruleAction(r, m) {
  const fo = r['filter outer'] || {};
  const fi = r['filter inner'] || {};
  const to = r['treatment outer'] || {};
  const ti = r['treatment inner'] || {};
  const rm = num(to.RemoveTags) || 0;

  if (rm === 3) return { text: 'dropped', pri: '' };

  const outer = addedTag(to, fo, fi);
  const inner = addedTag(ti, fo, fi);
  const added = [outer, inner].filter(Boolean);
  const kept = m.tags - Math.min(rm, m.tags);
  const pri = outer ? priNote(to) : inner ? priNote(ti) : '';
  let text;

  if (!added.length)
    text = kept === m.tags ? 'unchanged' : kept === 0 ? 'sent untagged' : 'outer tag removed';
  else if (kept === 0 || added.length <= rm)
    text = added.join(' outside ');  /* a rewrite: each removed tag is replaced */
  else
    text = 'adds ' + added.join(' outside ');  /* outside the tags it kept */

  const single = m.tags === 1 && kept === 0 && added.length === 1 && /^VLAN \d+$/.test(added[0]);
  return { text, pri, to: single ? added[0].slice(5) : null };
}

const hexToAscii = (h) => {
  const s = String(h || '').replace(/^0x/i, '');
  let out = '';
  for (let i = 0; i + 1 < s.length; i += 2) {
    const c = parseInt(s.slice(i, i + 2), 16);
    if (c < 0x20 || c > 0x7e) return '';
    out += String.fromCharCode(c);
  }
  return out;
};

function note(text, cls) {
  return el('p', 'me-note' + (cls ? ' ' + cls : ''), text);
}

/* --- the six renderers --------------------------------------------------- */

/*
 * What the stick believes its versions are, from the U-Boot environment. Read
 * alongside the MIB so the software-image card can compare the two: ME 7 is
 * what the OLT was TOLD, and these are what the partitions actually hold.
 */
let ENV = {};

function renderSwImage(box, dump) {
  const dl = el('dl', 'me-kv');
  for (const inst of dump.instances) {
    const ver = attr(inst, 'Version') || '(empty)';
    /* `Active` and `Committed`, not `IsActive`/`IsCommitted` -- read off a
       stick, after the preview stub had guessed the other spelling and this
       card silently showed no tags at all. */
    const act = Number(attr(inst, 'Active'));
    const com = Number(attr(inst, 'Committed'));
    const tags = [];
    if (act === 1) tags.push('running');
    if (com === 1) tags.push('committed');
    dl.append(el('dt', '', 'Image ' + (inst.id || '?')),
              el('dd', '', ver + (tags.length ? ' (' + tags.join(', ') + ')' : '')));
  }
  box.append(dl);
  box.append(note('The only version string your ISP sees. Check it here after every flash '
    + 'if it has to match the ONU you replaced.'));

  /*
   * The comparison that makes this card worth having. ME 7 is what the OLT was
   * told; sw_version<n> is what U-Boot records for the partition. On this
   * image omcid answers "0.0.0" unless the ONU identity switch is on, and then
   * OMCI_SW_VER1 for image 0 and OMCI_SW_VER2 for image 1. It reports image 0
   * as the running one whichever partition it runs from, until a download of
   * the OLT moves that, so the key follows the image and not the partition.
   * A difference
   * is usually that switch being off, and saying which key sets it is the
   * point. On the stock firmware the same question ("my OMCI software version
   * resets at every boot", Anime4000/RTL960x#30) has another answer, because
   * the stock image rewrites those keys itself.
   */
  const active = ENV.sw_active;
  const held = ENV['sw_version' + active];
  const run = dump.instances.find((i) => Number(attr(i, 'Active')) === 1);
  const told = run && attr(run, 'Version');

  if (!held || !told) return;
  if (told === held) {
    box.append(note('Matches what partition ' + active + ' holds.'));
    return;
  }
  const key = Number(run.id) === 1 ? 'OMCI_SW_VER2' : 'OMCI_SW_VER1';
  box.append(note('Partition ' + active + ' holds “' + held + '”, which is not '
    + 'what the OLT was told. That is expected here: omcid reports 0.0.0 '
    + 'unless the ONU identity switch is on (Config), and then ' + key
    + ' for this image. Set the key, turn the switch on and apply to choose '
    + 'the reported string -- a change the OLT sees, so only on a line that '
    + 'checks it.'));
}

function renderOlt(box, dump) {
  const inst = dump.instances[0];
  const hex = inst ? attr(inst, 'OltVendorId') : null;
  const code = hexToAscii(hex);
  const dl = el('dl', 'me-kv');

  dl.append(el('dt', '', 'Vendor'),
            el('dd', '', code ? code
                              : String(hex || 'not reported')));
  if (inst) {
    for (const [k, v] of inst.attrs) {
      if (/^oltvendorid$/i.test(k) || /^entity\s*id$/i.test(k)) continue;
      dl.append(el('dt', '', k), el('dd', '', v));
    }
  }
  box.append(dl);
}

function renderVlanFilter(box, dump) {
  const vids = [];

  for (const inst of dump.instances) {
    for (const [k, v] of inst.attrs) {
      if (!/^FilterTbl\[/i.test(k)) continue;
      const f = fields(v);
      if (f.VID !== undefined) vids.push(f.VID);
    }
  }

  if (!vids.length) {
    box.append(note('No tag filters are installed.'));
    return;
  }

  box.append(el('p', 'me-lead', vids.length === 1
    ? 'The OLT allows one VLAN on this line: ' + vids[0] + '.'
    : 'The OLT allows these VLANs on this line: ' + vids.join(', ') + '.'));
  box.append(note('Tag a VLAN outside that list and the ONU still reaches O5 '
    + 'while the traffic is discarded — which looks exactly like a dead line. '
    + 'The forwarding-operation byte that decides how strict each filter is '
    + 'shows unread in the raw view.'));
}

/*
 * The VLAN ids the tag filters of the OLT (ME 84) name, each once, in the order
 * they come, for the VLAN ID field on Config to offer. Only ids a manual tag
 * can carry, 1 to 4094: a filter on VID 0 matches priority-tagged frames,
 * which is not a VLAN to tag.
 */
function filterVids(dump) {
  const out = [];
  for (const inst of dump.instances) {
    for (const [k, v] of inst.attrs) {
      if (!/^FilterTbl\[/i.test(k)) continue;
      const vid = fields(v).VID;
      if (/^\d+$/.test(vid || '') && Number(vid) >= 1 && Number(vid) <= 4094 && !out.includes(String(Number(vid))))
        out.push(String(Number(vid)));
    }
  }
  return out;
}

function renderExtVlan(box, dump) {
  const rules = [];

  for (const inst of dump.instances) {
    for (const g of inst.groups) {
      if (!/^INDEX\b/i.test(g.label)) continue;
      const row = {};
      for (const [k, v] of g.attrs) row[k.toLowerCase()] = fields(v);
      rules.push(row);
    }
  }

  if (!rules.length) {
    box.append(note('No VLAN translation rules are installed: the OLT is not '
      + 'rewriting tags on this line.'));
    return;
  }

  const list = el('div', 'me-rules');
  let translated = null;

  for (const r of rules) {
    const m = ruleMatch(r);
    const line = el('div', 'me-rule');

    if (!m) {
      line.append(el('span', 'me-from', 'a rule this page does not read (see Raw)'));
      list.append(line);
      continue;
    }
    const act = ruleAction(r, m);
    line.append(el('span', 'me-from', m.what));
    /* The arrow and the result are one unit, so a narrow card wraps them
       together instead of leaving the arrow alone at the end of a line. */
    const res = el('span', 'me-result');
    res.append(el('span', 'me-arrow', '→'));
    res.append(el('span', 'me-to', act.text));
    if (act.pri) res.append(el('span', 'me-pri', act.pri));
    line.append(res);
    list.append(line);

    if (m.vid && act.to && act.to !== m.vid && translated === null)
      translated = { from: m.vid, to: act.to };
  }
  box.append(list);

  if (translated) {
    box.append(el('p', 'me-lead', 'The OLT expects VLAN ' + translated.to
      + ' on the fibre and calls it VLAN ' + translated.from + ' on your side.'));
    box.append(note('Which VLAN your router should tag depends on VLAN config mode '
      + '(Config page). With any value but 1 the stick applies these rules: your router '
      + 'tags VLAN ' + translated.from + ' and the stick sends it as VLAN ' + translated.to
      + ' on the fibre. With 1 the rules are not applied: with Stick tags (and a VLAN ID and priority set) your router '
      + 'sends untagged frames, and with Router tags (transparent) it tags VLAN '
      + translated.to + '.'));
  }
}

/*
 * What the OLT attached to the bridge.
 *
 * This can differ between lines and it is structural rather than a state
 * flag: one OLT's bridge can carry the physical Ethernet UNI *and* the
 * VEIP, another's just the VEIP alone. It is the question behind most of
 * the VEIP threads upstream.
 *
 * The TP type is resolved by POINTER, not by a table of type numbers: each
 * port's TPPointer is the entity id of a real managed entity on the same
 * stick -- 0x0101 is the EthUni that ME 11 reports, 0x0601 the VEIP that ME
 * 329 reports, and a bridge's `TPType 3` pointers are exactly the entity
 * ids of its GEM interworking TPs. So the naming below is checked against
 * the device rather than recalled from a specification.
 */
const TP_TYPES = {
  1:  'physical Ethernet UNI',
  3:  'GEM interworking TP',
  11: 'VEIP',
};

function renderBridge(box, dump) {
  const ports = [];

  for (const inst of dump.instances) {
    const type = attr(inst, 'TPType');
    const ptr = attr(inst, 'TPPointer');

    if (type === null) continue;
    ports.push({ port: attr(inst, 'PortNum'), bridge: attr(inst, 'BridgeIdPtr'),
                 type: Number(type), ptr });
  }
  if (!ports.length) {
    box.append(note('No bridge ports. The OLT has not built a data path.'));
    return;
  }

  const named = ports.filter((p) => TP_TYPES[p.type]);
  const uni = named.some((p) => p.type === 1);
  const veip = named.some((p) => p.type === 11);

  if (uni || veip) {
    box.append(el('p', 'me-lead', uni && veip
      ? 'The bridge carries both the physical Ethernet UNI and the VEIP.'
      : uni ? 'The bridge carries the physical Ethernet UNI.'
            : 'The bridge carries the VEIP, not the physical port.'));
  }

  const t = el('table', 'data');
  for (const p of ports) {
    const tr = el('tr');

    tr.append(el('td', 'mono', 'port ' + (p.port === null ? '?' : Number(p.port))));
    tr.append(el('td', null, TP_TYPES[p.type] || 'type ' + p.type));
    tr.append(el('td', 'mono', p.ptr || ''));
    t.append(tr);
  }
  box.append(t);
  box.append(note('Each row is a bridge port and what the OLT attached to it. '
    + 'The pointer is the entity id of a managed entity on this stick, so it '
    + 'can be looked up on the MIB tab; a type shown as a bare number is one '
    + 'no capture here has pinned down.'));
}

/* T-CONTs and GEM ports: what exists, not what each one is set to. The
   identifier a support thread asks for is the allocation or port id, not the
   entity id, so that is what is listed when the dump carries it. */
function renderIds(box, dump, card) {
  const vals = dump.instances.map((i) => {
    const v = card && card.key ? attr(i, card.key) : null;
    return v !== null && v !== '' && Number.isFinite(Number(v)) ? Number(v) : null;
  });
  /*
     The ONU creates every T-CONT it has at MIB reset, with no Alloc-ID; the
     OLT assigns one to each T-CONT it uses. G.988 (9.2.2) gives 255 as "no
     Alloc-ID assigned" on G.984 GPON, and 65535 on the later PON families.
     Counting those as provisioned turned five T-CONTs into sixteen.
  */
  const free = new Set(card && card.unassigned || []);
  const used = [];
  let spare = 0;
  dump.instances.forEach((inst, i) => {
    if (vals[i] === null) used.push(inst.id);
    else if (free.has(vals[i])) spare++;
    else used.push(String(vals[i]));
  });
  const by = card && card.key && vals.some((v) => v !== null) ? ', by ' + card.what : '';
  if (!used.length) {
    box.append(el('p', 'me-lead', 'None assigned'));
  } else {
    box.append(el('p', 'me-lead', used.length + (free.size ? ' assigned' : ' provisioned')
      + by + ': ' + used.join(', ')));
  }
  if (spare) {
    box.append(note(spare + ' unassigned: created by the ONU, not given an '
      + card.what + ' by the OLT.'));
  }
}

/* --- the installed VLAN rules ---------------------------------------------- */

/*
 * `omcicli services` of odi-oss omcid (docs/TOOLS.md, Installed VLAN rules):
 * one `service id=N key=value ...` line per occupied slot, then one `summary`
 * line. Returns { rows, summary }, or null when the answer has no summary
 * line, which is how an image without the verb, or an omcid that did not
 * answer, looks. Values are kept as printed, `?` included.
 */
function parseServices(raw) {
  const kv = (s) => {
    const out = {};
    for (const part of s.trim().split(/\s+/)) {
      const e = part.indexOf('=');
      if (e > 0) out[part.slice(0, e)] = part.slice(e + 1);
    }
    return out;
  };
  const rows = [];
  let summary = null;
  for (const line of String(raw || '').split('\n')) {
    if (/^service\s/.test(line)) rows.push(kv(line.slice(8)));
    else if (/^summary\s/.test(line)) summary = kv(line.slice(8));
  }
  return summary ? { rows, summary } : null;
}

/* The rules omcid has installed now, or null when they cannot be read. A
   question about a change waits for this, so not for long. */
async function installedRules() {
  const d = await fetchOmci({ cmd: 'services' }, { timeout: 10000 });
  return d.ok ? parseServices(d.raw) : null;
}

/* VLAN tables of the OLT omcid could not apply, from the summary line
   (`refused=N`); 0 without the key, which an older omcid does not print. */
function refusedRules(s) {
  const v = s && s.summary.refused;
  return /^\d+$/.test(v || '') ? Number(v) : 0;
}

const DIRS = { 1: 'upstream', 2: 'downstream', 3: 'both' };
const tagPair = (outer, inner) => (outer || '?') + ' / ' + (inner || '?');

/*
 * The card at the top of the tab: the rules omcid installed, one row per
 * service, as the daemon prints them. Nothing is mapped or guessed here: a
 * `?` the daemon could not establish stays a `?`. Returns null, and the tab
 * shows no card, when the answer is not one an omcid with the verb gives.
 */
function servicesCard(dump) {
  const s = dump.ok ? parseServices(dump.raw) : null;
  if (!s) return null;

  const card = el('section', 'me-card me-wide');
  card.append(el('h3', '', 'VLAN rules omcid installed'));
  card.append(el('p', 'me-src', 'omcli services'));
  const body = el('div', 'me-body');
  card.append(body);

  if (!s.rows.length) {
    card.classList.add('empty');
    body.append(el('p', 'me-state', 'None'), note('omcid has no VLAN rule installed for any service.'));
  } else {
    const t = el('table', 'data');
    const head = el('tr');
    for (const h of ['Service', 'State', 'Direction', 'Router side VLAN', 'Fibre side VLAN', 'GEM port'])
      head.append(el('th', '', h));
    t.append(head);
    for (const r of s.rows) {
      const tr = el('tr');
      tr.append(el('td', 'mono', r.id || '?'));
      tr.append(el('td', '', (r.state || '?') + (r.kind === 'drop' ? ', drop' : '')));
      tr.append(el('td', '', DIRS[r.dir] || r.dir || '?'));
      tr.append(el('td', 'mono', tagPair(r.wan_outer, r.wan_inner)));
      tr.append(el('td', 'mono', tagPair(r.pon_outer, r.pon_inner)));
      tr.append(el('td', 'mono', tagPair(r.us_gem, r.ds_gem)));
      t.append(tr);
    }
    const wrap = el('div', 'me-scroll');
    wrap.append(t);
    body.append(wrap);
    body.append(note('VLANs read outer / inner tag, GEM ports upstream / downstream. A number is a VLAN id, none means no tag, tagged means a tag with a VLAN '
      + 'the rule does not name, and ? means the stored rule does not say. live means omcid '
      + 'installed the rule, not that traffic passes.'));
  }
  const sm = s.summary;
  if (Number(sm.pending) > 0)
    body.append(note(sm.pending + ' pending: omcid could not remove the rule, so it may still be installed.', 'bad'));
  if (Number(sm.dry_run) > 0)
    body.append(note(sm.dry_run + ' dry-run: omcid did not send the rule to the switch.'));
  if (refusedRules(s) > 0)
    body.append(note(sm.refused + (refusedRules(s) === 1 ? ' VLAN table' : ' VLAN tables') + ' of your provider could not be '
      + 'applied, so the frames pass unchanged. If the internet does not work, choose the VLAN by hand (Config, '
      + 'VLAN). The log says which rule and why.'));
  if (sm.rebuild_pending === '1')
    body.append(note('A rebuild is pending: this may lag what the OLT provisioned.'));

  const det = el('details', 'me-raw');
  det.append(el('summary', '', 'Raw'));
  det.append(el('pre', '', dump.raw));
  body.append(det);
  return card;
}

/* --- the page ------------------------------------------------------------ */

let loaded = false;
let RUN = 0;

/*
 * A card is always in one of four states, and each says only what it knows:
 *   reading          the request is out
 *   could not read   the daemon failed, answered nothing, or answered 0 rows
 *                    for an entity the ONU always has
 *   none             a good read of a table the OLT fills, holding nothing
 *   the rows         rendered in sentences
 */
async function renderServices(force) {
  const host = $('#services-cards');

  if (loaded && !force) return;
  loaded = true;
  const run = ++RUN;
  host.textContent = '';

  /* The installed rules first, when the image has them: they answer the
     question most people open this tab with, which VLAN the router sends. */
  const svc = servicesCard(await fetchOmci({ cmd: 'services' }));
  if (run !== RUN) return;
  if (svc) host.append(svc);

  const slots = CARDS.map((c) => {
    const card = el('section', 'me-card reading');
    card.append(el('h3', '', c.title));
    const src = el('p', 'me-src', 'ME ' + c.me);
    const body = el('div', 'me-body');
    body.append(el('p', 'me-state', 'Reading\u2026'));
    card.append(src, body);
    card.setAttribute('aria-busy', 'true');
    host.append(card);
    return { c, card, src, body };
  });

  /* Never let the firmware read take the page down: it is context for one
     card, and the other six are worth rendering without it. */
  try { ENV = (await get('/api/firmware')).env || {}; } catch (e) { ENV = {}; }

  for (const { c, card, src, body } of slots) {
    const dump = await fetchMe(c.me);
    if (run !== RUN) return;
    card.classList.remove('reading');
    card.removeAttribute('aria-busy');
    body.textContent = '';
    /* The name the device printed, not the one we asked for. */
    if (dump.name) src.textContent = 'ME ' + c.me + ', ' + dump.name;

    const why = unavailable(dump) || (c.onu && !dump.instances.length
      ? 'The MIB answered with no rows, but the ONU always creates this entity itself, '
        + 'so the read is incomplete. It says nothing about the line.'
      : null);

    if (why) {
      card.classList.add('unread');
      body.append(el('p', 'me-state', 'Could not read'), note(why));
    } else if (!dump.instances.length && c.render === renderIds) {
      card.classList.add('empty');
      body.append(el('p', 'me-state', 'None'), note('The MIB holds none: the OLT has not provisioned any.'));
    } else {
      c.render(body, dump, c);
    }

    if (dump.truncated)
      body.append(note('This dump was longer than the daemon will hold; what '
        + 'you see is the start of it.', 'bad'));

    const det = el('details', 'me-raw');
    det.append(el('summary', '', 'Raw'));
    det.append(el('pre', '', dump.raw || '(no output)'));
    body.append(det);
  }
}

/* One ME 171 row in a line, as this card reads it; null for a row it does
   not read. The Topology tab draws its VLAN column with it. */
function ruleWords(g) {
  const r = {};
  for (const [k, v] of g.attrs) r[k.toLowerCase()] = fields(v);
  const m = ruleMatch(r);
  if (!m) return null;
  const act = ruleAction(r, m);
  return m.what + ' → ' + act.text + (act.pri ? ', ' + act.pri : '');
}

export { renderServices, ruleWords, filterVids, parseServices, installedRules, refusedRules, servicesCard };
