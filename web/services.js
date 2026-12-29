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
import { S } from './state.js';
import { omciState, LOOP_RESETS } from './linkcheck.js';
import { buildLanes, drawLanes, takeFlows, forgetRates, ratesShown } from './lanes.js';
import { CATALOG } from './mebrowser.js';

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
    box.append(note('Which VLAN your router should tag depends on the choice in Config, VLAN. '
      + 'With What the OLT set up the stick applies these rules: your router '
      + 'tags VLAN ' + translated.from + ' and the stick sends it as VLAN ' + translated.to
      + ' on the fibre. With the others the rules are not applied: your router sends untagged frames where the stick adds the VLAN, '
      + 'and tags VLAN ' + translated.to + ' where the stick passes it on.'));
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

/* The GEM ports the MIB calls multicast: the ones a multicast interworking TP
   (ME 281) points at. null when either table could not be read. */
function mcastGems(iw, gem) {
  if (unavailable(iw) || unavailable(gem) || iw.truncated || gem.truncated) return null;
  const port = new Map(gem.instances.map((i) => [Number(i.id), Number(attr(i, 'PortID'))]));
  return new Set(iw.instances.map((i) => port.get(Number(attr(i, 'GemCtpPtr')))).filter(Number.isFinite).map(String));
}

/* The traffic descriptor (ME 280) the OLT names for the way up of each GEM port
   the rules send on, by port: attribute 5 of ME 268, 0 for none. Direction 2 is
   down only. */
function usDescriptors(rows, gem) {
  const up = new Set(rows.filter((r) => r.dir !== '2' && r.kind !== 'drop').map((r) => r.us_gem));
  const out = new Map();
  for (const i of gem && !unavailable(gem) ? gem.instances : []) {
    const port = String(Number(attr(i, 'PortID')));
    if (up.has(port) && Number(attr(i, 'Direction')) !== 2 && Number(attr(i, 'UsTraffDescPtr')) > 0)
      out.set(port, Number(attr(i, 'UsTraffDescPtr')));
  }
  return out;
}

/* What those descriptors allow at most (PIR, G.988 9.2.12), in bytes/s by GEM
   port; null for one that could not be read. Left out: a descriptor the OLT
   did not create, which omcid ignores too, a peak of 0, which names none, and
   one no slower than the fibre itself (1244.16 Mbit/s up). */
function usLimits(named, td) {
  const out = new Map();
  const bad = unavailable(td);
  for (const [port, id] of named) {
    const d = bad ? null : td.instances.find((i) => Number(i.id) === id);
    const pir = d ? Number(attr(d, 'PIR')) : 0;
    if (d ? attr(d, 'PIR') === null : bad || td.truncated) out.set(port, null);
    else if (pir > 0 && pir < 155520000) out.set(port, pir);
  }
  return out;
}

/* The rules that compare a priority, from `omcicli dump conn`: bit 4 of the
   mode of either tag. The list of services does not print it. */
function priRules(raw) {
  const out = new Set();
  for (const m of String(raw || '').matchAll(/^SERVID (\d+):.*\n.*\bstagMode (\d+)\s+ctagMode (\d+)/gm))
    if ((Number(m[2]) | Number(m[3])) & 16) out.add(m[1]);
  return out;
}

/*
 * What the lanes are drawn from. The rules first, and nothing more when they
 * cannot be read; then the ONU state, and only when a rule calls for it the
 * tables that name the multicast GEM ports and the upload limits and the list
 * that says which rules compare a priority. One read after the other, on demand only. The first
 * read of the GEM port totals is last, before the lanes are drawn, so that the
 * line of the rates is there from the start or not at all.
 */
async function readLanes() {
  const dump = await fetchOmci({ cmd: 'services' });
  const out = { dump, state: null, asked: '', mcast: null, pri: null, limits: null, me268: null };
  const s = readRules(dump);
  if (!s) return out;
  const st = await fetchOmci({ cmd: 'state' });
  out.state = (omciState(st.raw) || {}).state;
  /* A cut answer may stop inside a number. */
  out.asked = st.truncated ? st.raw.slice(0, st.raw.lastIndexOf('\n') + 1) : st.raw;
  const iw = s.rows.some((r) => r.dir === '2') ? await fetchMe('281') : null;
  /* The GEM port table shows this same answer when the fold is open. */
  if (s.rows.length) out.me268 = await fetchMe('268');
  if (iw) out.mcast = mcastGems(iw, out.me268);
  const named = usDescriptors(s.rows, out.me268);
  if (named.size) out.limits = usLimits(named, await fetchMe('280'));
  if (buildLanes(s.rows, { mcast: out.mcast, values: S.VALUES }).some((l) => l.up && l.up.size > 1))
    out.pri = priRules((await fetchOmci({ cmd: 'dump', what: 'conn' })).raw);
  if (s.rows.length) await readFlows();
  return out;
}

/*
 * The totals behind the rates of the lanes: one file read in confd and no fork
 * (/api/flows), every LANE_MS while the lanes are on screen in a tab that is
 * shown. Not in the status poll, which every view and every other reader of
 * /api/status would pay for. No answer takes the figures off.
 * A read given up still waits its turn in confd, which answers one request at a
 * time, so the poll waits LANE_WAIT_MS for one before it asks again. The next
 * tick takes the figures off meanwhile.
 */
const LANE_MS = 10000;
const LANE_WAIT_MS = 60000;
async function readFlows(timeout = LANE_MS) {
  const d = await get('/api/flows', { timeout }).catch(() => null);
  takeFlows(d, performance.now());
}
let READING = false;
async function laneTick() {
  if (READING || S.REBOOTING || S.BUNDLING || document.hidden || !ratesShown()) return forgetRates();
  READING = true;
  try { await readFlows(LANE_WAIT_MS); } finally { READING = false; }
}

/* The rules of an answer, `cut` when it stops before the summary line: then
   the last line may have stopped inside a number, and is left out. null when
   it holds no rule list at all. */
function readRules(dump) {
  const s = parseServices(dump.raw);
  if (s) return dump.ok ? s : null;
  const raw = String(dump.raw || '');
  if (!dump.truncated || !/^service\s/m.test(raw)) return null;
  const rows = parseServices(raw.slice(0, raw.lastIndexOf('\n') + 1) + 'summary cut=1').rows;
  return { rows, summary: {}, cut: true };
}

/*
 * The card at the top of the tab: a lane for each service (lanes.js), then
 * what omcid says of the list as a whole, then the list itself, one row a
 * rule as the daemon prints it. In that table nothing is mapped or guessed: a
 * `?` the daemon could not establish stays a `?`. `ctx` is what readLanes()
 * read, less the dump.
 */
function servicesCard(dump, ctx = {}) {
  const s = readRules(dump);
  const card = el('section', 'me-card me-wide');
  card.append(el('h3', '', 'What the stick does with each service'));
  card.append(el('p', 'me-src', 'omcli services'));
  const body = el('div', 'me-body');
  card.append(body);

  const raw = () => {
    const det = el('details', 'me-raw');
    det.append(el('summary', '', 'Raw'));
    det.append(el('pre', '', dump.raw || '(no output)'));
    return det;
  };

  if (!s) {
    card.classList.add('unread');
    /* No answer is one thing, an omcid or a firmware without the list another. */
    const old = /needs the odi-oss omcid/.test(dump.error) || /^no such command: services/m.test(dump.raw)
      || (dump.ok && String(dump.raw || '').trim());
    body.append(el('p', 'me-state', old ? 'Not reported by this firmware' : 'Could not read'),
      note(old ? 'This firmware does not list the VLAN rules it applies. A current odi-oss image does. Until then, open the tables below: they show what the OLT asked for, which is not always what the stick does.'
        : String(unavailable(dump)).replace(/[^.]$/, '$&.') + ' This says nothing about the line. Wait a minute, then press Read again.'));
    if (dump.raw) body.append(raw());
    return card;
  }

  const off = ctx.state && ctx.state !== 'O5' ? ctx.state : null;
  if (!s.rows.length) {
    card.classList.add('empty');
    body.append(el('p', 'me-state', off ? 'Not registered (' + off + ')' : s.cut ? 'Could not read' : 'None'),
      note(off ? 'The OLT sets up the services after the stick registers (O5). Status shows which step it is at.'
        : s.cut ? 'The answer stopped before the first complete rule. Press Read again.'
          : 'omcid has no VLAN rule installed for any service'
          + (ctx.state === 'O5' ? ': the stick is registered, and the OLT has set up nothing it can carry to the router. '
            + 'Just after registration this takes some seconds: press Read again. If it stays, compare the identity in Config with the ONU of your provider, or ask the provider whether the service is active.' : '.')));
  } else {
    if (off) body.append(note('The stick is not registered now (' + off + '). These rules are from before, and carry nothing until it is back in O5.', 'bad'));
    if (s.cut) body.append(note('The list was longer than the web server can hold, so the services at its end are missing.', 'bad'));
    body.append(drawLanes(buildLanes(s.rows, { mcast: ctx.mcast, pri: ctx.pri, limits: ctx.limits, values: S.VALUES }), S.VALUES, !s.cut));
    if (!ctx.mcast && s.rows.some((r) => r.dir === '2'))
      body.append(note('The table of multicast GEM ports could not be read, so a multicast lane is not named as one.'));
  }

  const sm = s.summary;
  const mgmt = S.VALUES.MGMT_VLAN;
  if (s.rows.length && /^\d+$/.test(mgmt || '') && Number(mgmt) > 0 && S.FW.mgmt_vlan)
    body.append(note('VLAN ' + Number(mgmt) + ' is set as the management VLAN of the stick (Config, Network). '
      + (Number(S.FW.mgmt_vlan_clash) === Number(mgmt) ? 'It is suspended, because the OLT uses the same VLAN for a service.'
        : 'What the router sends on it is for the stick and does not go to the operator.')));
  if (Number(sm.pending) > 0)
    body.append(note(sm.pending + ' pending: omcid could not remove the rule, so it may still be installed.', 'bad'));
  if (Number(sm.dry_run) > 0)
    body.append(note(sm.dry_run + ' dry-run: omcid did not send the rule to the switch.'));
  if (refusedRules(s) > 0)
    body.append(note(sm.refused + (refusedRules(s) === 1 ? ' VLAN table' : ' VLAN tables') + ' of your provider could not be '
      + 'applied, so the frames pass unchanged. If the internet does not work, choose the VLAN by hand (Config, '
      + 'VLAN). The log says which rule and why.'));
  if (sm.rebuild_pending === '1')
    body.append(note('A rebuild is pending: this may lag what the OLT provisioned. Press Read again in a few seconds.'));

  if (s.rows.length) {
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
    const det = el('details', 'me-raw');
    det.append(el('summary', '', 'Every rule omcid installed (' + s.rows.length + ')'), wrap,
      note('VLANs read outer / inner tag, GEM ports upstream / downstream. A number is a VLAN id, none means no tag, tagged means a tag with a VLAN '
      + 'the rule does not name, and ? means the stored rule does not say. live means omcid '
      + 'installed the rule, not that traffic passes.'));
    body.append(det);
  }
  body.append(raw());
  return card;
}

/* --- what the OLT asked for ------------------------------------------------ */

const OPS = { create: 'Create', delete: 'Delete', set: 'Change', get: 'Read', get_next: 'Read more of',
  get_cur: 'Read the counters of', get_current_data: 'Read the counters of', test: 'Test' };
/* Requests that name no class worth saying; a refused restart comes as its number. */
const WHOLE = { upload: 'Read everything (MIB upload)', upload_next: 'Read everything (MIB upload)', alarms: 'List the alarms',
  alarms_next: 'List the alarms', reboot: 'Restart the stick', 25: 'Restart the stick', sync_time: 'Set the clock' };
const REFUSALS = { processing_error: 'could not be done', not_supported: 'the stick does not do this', parameter_error: 'a value is not valid',
  unknown_me: 'the stick does not have this', unknown_instance: 'no such entry', device_busy: 'busy', instance_exists: 'it exists already',
  attr_failed: 'some of the values are not supported' };
const LOID_BAD = { loid_error: 'The OLT says the LOID is wrong.', password_error: 'The OLT says the LOID password is wrong.',
  duplicate_loid: 'The OLT says another ONU has the same LOID.' };
const LOID_ELSE = { undetermined: 'The OLT has not decided on the LOID yet.', success: 'The OLT accepted the LOID.' };

function requestWords(op, cls) {
  /* A type without a name is `25` in a refusal and `mt25` before a reset. */
  const type = Number(op.replace(/\D/g, ''));
  const whole = WHOLE[op] || (type >= 19 && type <= 23 && 'Install a new firmware (software download)');
  if (whole) return whole;
  const c = CATALOG.find((x) => x.classId === Number(cls));
  return (OPS[op] || 'Message type ' + type + ' on') + ' ' + (c ? c.title + ' (class ' + cls + ')' : 'class ' + cls);
}

const refusalWords = (r) => REFUSALS[r] || 'result code ' + r.replace(/\D/g, '');

/*
 * The end of `omcli state` (odi-oss docs/TOOLS.md): what omcid refused or did
 * not know since the stick started, and from a newer omcid the last request
 * before the last MIB reset (`pre-reset`), the identity attributes the OLT was
 * given (`olt read`) and the LOID result (`loid status`). A line that is not
 * there, or holds only `?` (omcid restarted and does not know), gives nothing: it
 * is never told as "no". The same answer holds the serial number, so nothing is kept but the fields named here.
 */
function parseAsked(raw) {
  const text = String(raw || '');
  const m = (re) => re.exec(text);
  const n = m(/^rejected\s*: (\d+)/m);
  const u = m(/^unknowns\s*: me (\d+)\s+msg (\d+)/m);
  const more = m(/^ +(\d+) more in /m);
  const pre = m(/^pre-reset\s*: op=(\w+) class=(\d+) inst=\d+ result=(\w+) gap_s=(\d+)\s*$/m);
  const read = m(/^olt read\s*: get=(\S+)/m);
  const loid = m(/^loid status\s*: onu_g=(\S+) ctc=(\S+)/m);
  return {
    refused: n ? Number(n[1]) : null,
    /* The third count, `no instance`, is of requests that got a normal answer. */
    unknown: u ? Number(u[1]) + Number(u[2]) : 0,
    list: [...text.matchAll(/^ +rejected class=(\d+) op=(\w+) .*?\bresult=(\w+).*? count=(\d+)/gm)]
      .map(([, cls, op, result, count]) => ({ cls, op, result, count: Number(count) })),
    more: more ? Number(more[1]) : 0,
    pre: pre && { op: pre[1], cls: pre[2], result: pre[3], gap: Number(pre[4]) },
    /* The names omcid prints, as words. */
    read: read && !/^(none|\?)$/.test(read[1]) ? read[1].replace(/_/g, ' ').replace(/loid|\bid\b|omcc/g, (x) => x.toUpperCase()).split(',') : [],
    loid: loid ? [...new Set([loid[1], loid[2]])].filter((x) => x !== 'none') : [],
  };
}

function gapWords(s) {
  return s < 120 ? s + ' s' : s < 7200 ? Math.round(s / 60) + ' min' : Math.round(s / 3600) + ' h';
}

/*
 * The card under the lanes, or null when there is nothing to say. One quiet
 * line when nothing was refused, with the rest folded: a refusal is seldom a
 * fault, so nothing here is red but a LOID the OLT did not take, and the fold
 * opens by itself only while the OLT starts the set-up over and over.
 */
function askedCard(raw) {
  const a = parseAsked(raw);
  /* omcid keeps the flag for a while after a loop ends: the count says it goes on. */
  const r = (omciState(raw) || {}).resets;
  const loop = !!r && r.loop && r.recent >= LOOP_RESETS;
  const more = [];
  const bad = a.loid.filter((x) => LOID_BAD[x]);

  if (a.read.length) {
    more.push('Identity the OLT read by name since the last MIB reset: '
      + a.read.join(', ').replace('?', 'and maybe more (omcid restarted since)')
      + '. It gets the serial number and most of the others in other ways too, so one that is not here may still be checked.');
  }
  if (a.pre) {
    const res = a.pre.result;
    more.push('The last request before the last MIB reset of the OLT (' + gapWords(a.pre.gap) + ' before): ' + requestWords(a.pre.op, a.pre.cls) + '. '
      + (res === 'success' ? 'The stick answered it.' : res === 'partial' ? 'The stick answered part of it, as not everything fits in one answer.'
        : res === 'none' ? 'It asked for no answer.' : 'The stick refused it: ' + refusalWords(res) + '.')
      + (loop ? ' The OLT keeps starting the set-up again: it may not accept what the stick answers, or the line drops in between (see Status).' : ''));
  }
  if (more.length) more.unshift('A MIB reset is how the OLT starts to set up the stick.');
  const other = a.loid.includes('success') ? 'success' : a.loid[0];
  if (other && !bad.length) more.push(LOID_ELSE[other] || 'The OLT gave a result for the LOID that this page does not know.');

  if (!a.refused && !a.unknown && !bad.length && !more.length) return null;

  const card = el('section', 'me-card me-wide');
  const body = el('div', 'me-body');
  card.append(el('h3', '', 'What the OLT asked for'), el('p', 'me-src', 'omcli state'), body);
  for (const x of bad)
    body.append(note(LOID_BAD[x] + ' Check it in Config, Line.', 'bad'));

  if (a.refused || a.unknown) {
    const n = (c, what) => c + ' ' + what + (c === 1 ? '' : 's');
    body.append(el('p', 'me-lead', [a.refused && 'The stick refused ' + n(a.refused, 'request') + ' of the OLT since it started.',
      a.unknown && 'The OLT sent ' + n(a.unknown, 'kind') + ' of request the stick does not know.'].filter(Boolean).join(' ')),
    note('Most of this is harmless: an OLT asks every stick for things only some have, and goes on. It matters only when '
      + 'the line does not come up or a service is missing.'));
  } else if (a.refused === 0) {
    body.append(note('The stick refused no request of the OLT since it started.'));
  }
  if (a.list.length) {
    const t = el('table', 'data');
    const head = el('tr');
    for (const h of ['Request', 'Why it was refused', 'Times']) head.append(el('th', '', h));
    t.append(head);
    for (const r of a.list) {
      const tr = el('tr');
      tr.append(el('td', '', requestWords(r.op, r.cls)), el('td', '', refusalWords(r.result)), el('td', '', String(r.count)));
      t.append(tr);
    }
    body.append(t);
  }
  if (a.more || a.unknown)
    body.append(note((a.more ? a.more + ' more were refused. ' : '') + 'The diagnostics bundle (System, Logs & tools) names the rest, in omcid-unknown.txt.'));
  if (more.length) {
    const det = el('details', 'me-raw');
    det.open = loop;
    det.append(el('summary', '', 'What the OLT read, and its last request before a reset'), ...more.map((x) => note(x)));
    body.append(det);
  }
  return card;
}

/* --- the page ------------------------------------------------------------ */

let loaded = false;
let RUN = 0;
let DRAWN = 0;       /* the run whose lanes are on screen */
let TABLED = 0;      /* the run whose tables were asked for */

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
  /* The fold is in the page and never redrawn, so it stays as it was left. */
  $('#services-tables').ontoggle = () => readTables();

  if (loaded && !force) return;
  loaded = true;
  const run = ++RUN;
  host.textContent = '';
  $('#services-table-cards').textContent = '';
  $('#services-table-cards').append(el('p', 'me-state', 'Reading\u2026'));

  /* The installed rules first: they answer the question most people open this
     tab with, which VLAN the router sends. */
  const wait = el('section', 'me-card me-wide reading');
  wait.append(el('h3', '', 'What the stick does with each service'), el('p', 'me-state', 'Reading\u2026'));
  wait.setAttribute('aria-busy', 'true');
  host.append(wait);
  const { dump: rules, me268, ...ctx } = await readLanes();
  if (run !== RUN) return;
  wait.replaceWith(servicesCard(rules, ctx));
  const asked = askedCard(ctx.asked);
  if (asked) host.append(asked);
  DRAWN = run;
  await readTables(me268);
}

/*
 * The tables behind the lanes. Each one is another omcicli run on the stick, so
 * they are read only while the fold is open, once for each read of the lanes and
 * after them. `me268` is the GEM port answer of the lanes, when the tables follow
 * right after it: a fold opened later reads its own, as that answer may be old.
 */
async function readTables(me268) {
  const run = RUN;
  if (!$('#services-tables').open || DRAWN !== run || TABLED === run) return;
  TABLED = run;
  const grid = $('#services-table-cards');
  grid.textContent = '';

  const slots = CARDS.map((c) => {
    const card = el('section', 'me-card reading');
    card.append(el('h3', '', c.title));
    const src = el('p', 'me-src', 'ME ' + c.me);
    const body = el('div', 'me-body');
    body.append(el('p', 'me-state', 'Reading\u2026'));
    card.append(src, body);
    card.setAttribute('aria-busy', 'true');
    grid.append(card);
    return { c, card, src, body };
  });

  /* Never let the firmware read take the page down: it is context for one
     card, and the other six are worth rendering without it. */
  try { ENV = (await get('/api/firmware')).env || {}; } catch (e) { ENV = {}; }

  for (const { c, card, src, body } of slots) {
    const dump = c.me === '268' && me268 ? me268 : await fetchMe(c.me);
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

export { renderServices, laneTick, LANE_MS, ruleWords, filterVids, fields, parseServices, installedRules, refusedRules, servicesCard, askedCard };
