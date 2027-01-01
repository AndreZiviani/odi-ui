/*
 * What a value has to satisfy before it is worth sending.
 *
 * These mirror the daemon's checks rather than replacing them: anything
 * reachable over HTTP is validated there too, since a request need not come
 * from this page. What they buy is telling the user before the write instead of
 * after it.
 */

import { joined, ending, trText, setText, setAttr } from './i18n.js';
import { S, EDITS, dependsUnmet, VLAN_SET, vlanNow, twoTags } from './state.js';

function rangeBad(row, raw) {
  const m = S.META[row.name];
  if (!m || !m.range || raw === '' || raw === undefined) return null;
  const [lo, hi] = m.range.split('-').map(Number);
  const n = Number(raw);
  if (!Number.isFinite(n) || n < lo || n > hi) return trText('validate.outside')`outside ${lo}–${hi}`;
  return null;
}

/*
 * OMCI_FIXED_ME, the grammar the daemon and omcid both hold to. Up to 16
 * entries separated by commas or spaces, in two forms:
 *
 *   CLASS:HEX                     any instance of the class, not in the MIB
 *                                 upload (the legacy form, "any" below)
 *   CLASS:INSTANCE:ATTR:HEX       one attribute of the entity at INSTANCE
 *
 * CLASS is decimal 1-65535, INSTANCE decimal or 0x hex 0-65535, ATTR decimal
 * 1-16, HEX 1 to 25 bytes with an optional 0x. A row is the entry before it
 * is spelled out: {cls, inst, attr, hex} as typed, inst and attr 'any' (or
 * empty) for the legacy form.
 */
const FME_MAX_ENTRIES = 16;
const isAny = (v) => v === '' || String(v).toLowerCase() === 'any';

/* What is wrong with each field of a row: {cls, inst, attr, hex} reasons,
   the fields that are fine absent. */
function fixedMeRowProblems(r) {
  const p = {};
  if (!/^\d{1,5}$/.test(r.cls) || Number(r.cls) < 1 || Number(r.cls) > 65535) {
    p.cls = trText('validate.classADecimalNumber1')`class: a decimal number, 1–65535`;
  }
  if (isAny(r.inst) !== isAny(r.attr)) {
    const both = trText('validate.instanceAndAttributeAreEither')`instance and attribute are either both “any” or both set`;
    if (isAny(r.inst)) p.inst = both; else p.attr = both;
  } else if (!isAny(r.inst)) {
    const hexInst = /^0[xX][0-9a-fA-F]{1,4}$/.test(r.inst);
    if (!hexInst && !(/^\d{1,5}$/.test(r.inst) && Number(r.inst) <= 65535)) {
      p.inst = trText('validate.instance065535DecimalOr')`instance: 0–65535, decimal or 0x hex`;
    }
    if (!/^\d{1,2}$/.test(r.attr) || Number(r.attr) < 1 || Number(r.attr) > 16) {
      p.attr = trText('validate.attributeADecimalNumber1')`attribute: a decimal number, 1–16`;
    }
  }
  if (!/^(0[xX])?([0-9a-fA-F]{2}){1,25}$/.test(r.hex)) {
    p.hex = trText('validate.bytesHexOf1To')`bytes: hex of 1 to 25 bytes (an even count of digits)`;
  }
  return p;
}

/* The first thing wrong with a row, or null. */
const fixedMeRowProblem = (r) => Object.values(fixedMeRowProblems(r))[0] || null;

const instNum = (i) => (/^0[xX]/.test(i) ? parseInt(i.slice(2), 16) : Number(i));

/* Whether the destination is the network the stick is on (a subnet of
   mgmtSubnets: same address and length): the kernel already routes it, and a
   route there would replace the link route and cut the stick off when it is
   flushed. network.sh route_own_net turns the key off for it and the daemon
   refuses it (src/routes.c, lan_routes_refusal). Null when it is not, when the
   row is not a valid destination or the subnets are not judgeable yet. */
function routeDestProblem(dest, ctx = defaultCtx) {
  const m = /^([0-9.]+)\/([1-9]\d?)$/.exec(dest);
  const q = m && quadOf(m[1]);
  const subs = mgmtSubnets(ctx);
  if (!q || !subs || Number(m[2]) > 32) return null;
  const d = quadNum(q);
  const len = Number(m[2]);
  const hit = subs.find((s) => s.net === d && s.text.endsWith(`/${len}`));
  return hit ? trText('validate.destinationIsTheNetworkThe')`destination ${dest} is the network the stick is on: the kernel already routes it, and a route there would cut the stick off when it is removed` : null;
}

/* What is wrong between rows that are each fine, or null: too many, a class
   in both forms, a class twice in the legacy form, a slot twice. */
function fixedMeSetProblem(rows) {
  if (rows.length > FME_MAX_ENTRIES) return trText('validate.atMostEntries')`at most ${FME_MAX_ENTRIES} entries`;
  const seen = new Map();
  for (const r of rows) {
    const cls = Number(r.cls);
    const slot = isAny(r.inst) ? 'any' : instNum(r.inst) + ':' + Number(r.attr);
    const prev = seen.get(cls) || new Set();
    if (prev.has(slot)) {
      return slot === 'any' ? trText('validate.classIsListedTwice')`class ${cls} is listed twice`
        : trText('validate.classInstanceAttributeIsListed')`class ${cls}, instance ${slot.split(':')[0]}, attribute ${slot.split(':')[1]} is listed twice`;
    }
    if ((slot === 'any' && prev.size) || (slot !== 'any' && prev.has('any'))) {
      return trText('validate.classIsInBothForms')`class ${cls} is in both forms: all instances, and a single instance`;
    }
    prev.add(slot);
    seen.set(cls, prev);
  }
  return null;
}

/* The key's string as rows; each row also carries `bad`, the reason its entry
   does not parse (a wrong number of colons), null when it does. */
function fixedMeParse(raw) {
  if (!raw) return [];
  return raw.split(/[ ,]+/).filter((e) => e !== '').map((e) => {
    const f = e.split(':');
    if (f.length === 2) return { cls: f[0], inst: 'any', attr: 'any', hex: f[1], bad: null };
    if (f.length === 4) return { cls: f[0], inst: f[1], attr: f[2], hex: f[3], bad: null };
    return { cls: f[0], inst: '', attr: '', hex: f.slice(1).join(':'), bad: trText('validate.notClassHexOrClass')`not CLASS:HEX or CLASS:INSTANCE:ATTR:HEX` };
  });
}

/* Rows back to the key's string. Typed text goes out as typed, so a row that
   is not complete yet makes a string the check refuses, not a silent one. */
function fixedMeSerialise(rows) {
  return rows.filter((r) => !(r.cls === '' && isAny(r.inst) && isAny(r.attr) && r.hex === ''))
    .map((r) => (isAny(r.inst) && isAny(r.attr) ? `${r.cls}:${r.hex}` : `${r.cls}:${r.inst}:${r.attr}:${r.hex}`))
    .join(',');
}

const FME_HELP = trText('validate.upToEntriesClassHex')`up to ${FME_MAX_ENTRIES} entries, CLASS:HEX or CLASS:INSTANCE:ATTR:HEX, separated by commas or spaces`;

/* RTK_DEVINFO_SPECVER, the stock FwdOp override, as omcid and src/mib.c read
   it: up to 12 entries separated by commas or spaces, INSTANCE[:FWDOP], each
   number decimal or 0x hex (instance 0..65535, code 0..255), no instance twice. */
const FWDOP_HELP = trText('validate.upTo12EntriesEntity')`up to 12 entries, ENTITY or ENTITY:FWDOP (e.g. 0x1102:0x00), separated by commas`;
function fwdopNum(s, maxdig, max) {
  const m = /^0[xX]([0-9a-fA-F]{1,4})$/.exec(s);
  const n = m ? parseInt(m[1], 16) : new RegExp(`^\\d{1,${maxdig}}$`).test(s) ? Number(s) : NaN;
  return Number.isInteger(n) && n <= max ? n : null;
}
function fwdopProblem(raw) {
  if (raw === '') return null;
  const parts = raw.split(/[ ,]+/).filter((p) => p !== '');
  if (parts.length > 12) return FWDOP_HELP;
  const seen = new Set();
  for (const [n, p] of parts.entries()) {
    const [inst, code, extra] = p.split(':');
    const i = fwdopNum(inst, 5, 65535);
    if (i === null || extra !== undefined) return trText('validate.entry')`entry ${n + 1}: ${FWDOP_HELP}`;
    if (code !== undefined && fwdopNum(code, 3, 255) === null) {
      return trText('validate.entryTheFwdopIs0x00')`entry ${n + 1}: the FwdOp is 0x00 to 0xff`;
    }
    if (seen.has(i)) return trText('validate.entryEntityIsAlreadyListed')`entry ${n + 1}: entity ${inst} is already listed`;
    seen.add(i);
  }
  return null;
}

/*
 * LAN_ROUTES, the static routes of the management interface (src/mib.c,
 * lan_routes_parse, is the daemon copy; odi-oss mgmt-addr.sh and network.sh
 * read it). Up to 8 entries "DEST via GW" separated by commas. DEST is the
 * word default or a CIDR a.b.c.d/len (len 0 to 32, host bits zero); GW is an
 * IPv4 address inside a subnet the stick holds on its management device: the
 * first address and netmask, or the second pair while LAN_ENABLE_IP2 is 1.
 * The firmware turns the whole key off on anything else, or on a destination
 * named twice, so the page refuses it before the write. A row is
 * {dest, gw} as typed.
 */
const ROUTES_MAX = 8;
const ROUTES_FORM = trText('validate.eachRouteIsDestVia')`each route is DEST via GATEWAY, separated by commas, e.g. default via 192.168.1.254`;
const quadNum = (q) => ((q[0] << 24) | (q[1] << 16) | (q[2] << 8) | q[3]) >>> 0;

/* The string of the key as rows, tolerating extra spaces and a space after the
   comma. An entry that is not DEST via GW keeps its text in dest, so the
   editor shows what is wrong rather than dropping it. */
function routesParse(raw) {
  if (!raw || !raw.trim()) return [];
  return raw.split(',').map((e) => {
    const m = /^\s*(\S+)\s+via\s+(\S+)\s*$/.exec(e);
    return m ? { dest: m[1], gw: m[2] } : { dest: e.trim(), gw: '' };
  });
}

/* Rows back to the string of the key, canonical: DEST via GW joined by a bare
   comma. A row with both fields empty is dropped; an unfinished row goes out
   as typed, so the check refuses the string instead of quietly losing it. */
function routesSerialise(rows) {
  return rows.filter((r) => !(r.dest === '' && r.gw === ''))
    .map((r) => `${r.dest} via ${r.gw}`).join(',');
}

/* What is wrong with each field of a row: {dest, gw} reasons, absent when fine. */
function routeRowProblems(r) {
  const p = {};
  if (r.dest !== 'default') {
    const m = /^([0-9.]+)\/(0|[1-9]\d?)$/.exec(r.dest);
    const q = m && quadOf(m[1]);
    if (!q || Number(m[2]) > 32) {
      p.dest = trText('validate.destinationDefaultOrANetwork')`destination: default, or a network like 10.0.0.0/8 (prefix 0 to 32)`;
    } else {
      const len = Number(m[2]);
      const mask = len ? (0xffffffff << (32 - len)) >>> 0 : 0;
      if ((quadNum(q) & ~mask) >>> 0) {
        p.dest = trText('validate.destinationHasHostBitsSet')`destination: ${r.dest} has host bits set; the network is ${[24, 16, 8, 0].map((s) => (quadNum(q) & mask) >>> s & 255).join('.')}/${len}`;
      }
    }
  }
  if (!quadOf(r.gw)) p.gw = trText('validate.gatewayAnIpv4AddressLike')`gateway: an IPv4 address like 192.168.1.254`;
  return p;
}

/* The subnets the stick holds, as the routes see them: [{net, mask, text}],
   the second only while it is on, and the network of MGMT_VLAN_ADDR while the
   management VLAN is configured (vlanSubnet; network.sh installs those routes
   on the VLAN device). Null when an address or netmask is not usable yet (it
   has its own message), and while /etc/config/lan-ip exists: network.sh then
   takes the address from that file, so the keys here are not what the stick
   uses (src/routes.c, mgmt_judgeable). */
function mgmtSubnets(ctx = defaultCtx) {
  if (ctx.lanipOverride !== undefined ? ctx.lanipOverride : S.FW && S.FW.lanip_override) return null;
  const val = (k, d) => {
    const v = ctx.get(k);
    return v === undefined || v === '' ? d : v;
  };
  const one = (ip, mask) => {
    const a = quadOf(ip);
    const m = quadOf(mask);
    if (!a || !m) return null;
    const mm = quadNum(m);
    const net = (quadNum(a) & mm) >>> 0;
    const bits = mm.toString(2).replace(/0/g, '').length;
    return { net, mask: mm, ip: quadNum(a), text: `${[24, 16, 8, 0].map((s) => net >>> s & 255).join('.')}/${bits}` };
  };
  const out = [];
  const first = one(val('LAN_IP_ADDR', '192.168.1.1'), val('LAN_SUBNET', '255.255.255.0'));
  if (!first) return null;
  out.push(first);
  if (val('LAN_ENABLE_IP2', '0') === '1' && val('LAN_IP_ADDR2', '') !== '') {
    const second = one(val('LAN_IP_ADDR2', ''), val('LAN_SUBNET2', '255.255.255.0'));
    if (!second) return null;
    out.push(second);
  }
  const vlan = vlanSubnet(ctx);
  if (vlan) out.push(vlan);
  return out;
}

/* The management VLAN network as a route subnet, or null: only while the VLAN
   is configured, as network.sh vlan_cfg judges it (src/routes.c,
   mgmt_vlan_net): MGMT_VLAN 2 to 4094, a valid MGMT_VLAN_ADDR whose network
   overlaps neither management subnet. The OLT service list is not consulted:
   it changes while the stick runs and does not decide whether the routes are
   valid. */
function vlanSubnet(ctx = defaultCtx) {
  const vid = vlanVid(ctx.get('MGMT_VLAN') === undefined ? '' : ctx.get('MGMT_VLAN'));
  const addr = vlanAddrParse(ctx.get('MGMT_VLAN_ADDR') === undefined ? '' : ctx.get('MGMT_VLAN_ADDR'));
  if (!vid || !addr || addr.why) return null;
  if (vlanOverlap(addr, vlanKeepOut(ctx))) return null;
  return { net: addr.net, mask: addr.mask, ip: addr.ip, text: `${quadText(addr.net)}/${addr.len}` };
}

/* The first of the subnets `subs` (vlanKeepOut) that the VLAN address (vlanAddrParse)
   shares an address with, or null. */
function vlanOverlap(addr, subs) {
  for (const s of subs || []) {
    const l = Math.min(addr.len, s.len);
    const m = l ? (0xffffffff << (32 - l)) >>> 0 : 0;
    if (((addr.ip & m) >>> 0) === ((s.ip & m) >>> 0)) return s;
  }
  return null;
}

/* Whether the gateway is inside a management subnet; null when it is, or when
   it or the subnets are not judgeable yet. */
function routeGatewayProblem(gw, ctx = defaultCtx) {
  const q = quadOf(gw);
  const subs = mgmtSubnets(ctx);
  if (!q || !subs) return null;
  const g = quadNum(q);
  const inside = subs.filter((s) => (g & s.mask) >>> 0 === s.net);
  if (!inside.length) {
    return trText('validate.gatewayIsNotInsideThe')`gateway ${gw} is not inside ${joined(subs.map((s) => s.text), trText('state.or')` or `)}, the management subnet${ending(subs.length > 1 ? 's' : '')}: the stick cannot reach it`;
  }
  if (subs.some((s) => s.ip === g)) return trText('validate.gatewayIsTheAddressOf')`gateway ${gw} is the address of the stick itself`;
  if (inside.every((s) => g === s.net || g === ((s.net | ~s.mask) >>> 0))) {
    return trText('validate.gatewayIsTheNetworkOr')`gateway ${gw} is the network or broadcast address of the subnet, which no host can use`;
  }
  return null;
}

/* What is wrong between rows that are each fine, or null: too many, a
   destination twice (default and 0.0.0.0/0 are the same one). */
function routesSetProblem(rows) {
  if (rows.length > ROUTES_MAX) return trText('validate.atMostRoutes')`at most ${ROUTES_MAX} routes`;
  const seen = new Set();
  for (const r of rows) {
    const key = r.dest === 'default' ? '0.0.0.0/0' : r.dest;
    if (seen.has(key)) return trText('validate.isListedTwice')`${r.dest} is listed twice`;
    seen.add(key);
  }
  return null;
}

function routesProblem(raw, ctx = defaultCtx) {
  if (raw === '') return null;
  const rows = routesParse(raw);
  if (!rows.length || routesSerialise(rows) !== raw.replace(/, /g, ',')) return ROUTES_FORM;
  for (const [n, r] of rows.entries()) {
    const why = Object.values(routeRowProblems(r))[0];
    if (why) return trText('validate.route')`route ${n + 1}: ${why}`;
  }
  const set = routesSetProblem(rows);
  if (set) return set;
  for (const [n, r] of rows.entries()) {
    const why = routeDestProblem(r.dest, ctx) || routeGatewayProblem(r.gw, ctx);
    if (why) return trText('validate.route')`route ${n + 1}: ${why}`;
  }
  return null;
}

function fixedMeProblem(raw) {
  if (raw === '') return null;
  if (!/^[^ ,]+([ ,]+[^ ,]+)*$/.test(raw)) return trText('validate.aSeparatorWithNoEntry')`a separator with no entry beside it; ${FME_HELP}`;
  const rows = fixedMeParse(raw);
  for (const [n, r] of rows.entries()) {
    const why = r.bad || fixedMeRowProblem(r);
    if (why) return trText('validate.entry')`entry ${n + 1}: ${why}`;
  }
  return fixedMeSetProblem(rows);
}

/*
 * Everything wrong with a value, in one place, so the field marking and the
 * Save gate cannot disagree about what is acceptable.
 *
 * These checks mirror the daemon's rather than replacing them — anything
 * reachable over HTTP is validated there too, since a request need not come
 * from this page. What they buy is telling the user before the write instead of
 * after it.
 */
/*
 * The management address and its netmask are judged together, as network.sh
 * judges them at every boot (and src/mib.c, lan_pair_refusal, on the daemon
 * side): an address that is the network or broadcast address of its mask is
 * refused. The other half is the pending edit, else the stored value, else
 * the /24 network.sh assumes for a missing mask. Null when fine, or when the
 * other half is itself unusable (it has its own message).
 */
const LAN_PAIRS = {
  LAN_IP_ADDR: ['LAN_SUBNET', true], LAN_SUBNET: ['LAN_IP_ADDR', false],
  LAN_IP_ADDR2: ['LAN_SUBNET2', true], LAN_SUBNET2: ['LAN_IP_ADDR2', false],
};
function quadOf(v) {
  const o = String(v).split('.');
  if (o.length !== 4 || !o.every((x) => /^(0|[1-9]\d{0,2})$/.test(x) && Number(x) <= 255)) return null;
  return o.map(Number);
}
/* Where a rule looks for the other half of a pair: the pending edits, then the
   stored values. Restore passes its own, so a backup is judged as a whole. */
const defaultCtx = { get: (k) => (EDITS.has(k) ? EDITS.get(k) : S.VALUES[k]) };

function hostMaskProblem(name, raw, ctx = defaultCtx) {
  const pair = LAN_PAIRS[name];
  if (!pair) return null;
  const [other, isAddr] = pair;
  let o = ctx.get(other);
  if (isAddr && !o) o = '255.255.255.0';
  if (!o) return null;
  const ip = quadOf(isAddr ? raw : o);
  const mk = quadOf(isAddr ? o : raw);
  if (!ip || !mk) return null;
  if (ip[0] < 1 || ip[0] > 223 || ip[0] === 127) return null;
  const inv = (~(((mk[0] << 24) | (mk[1] << 16) | (mk[2] << 8) | mk[3]) >>> 0)) >>> 0;
  if (mk[0] !== 255 || (inv & (inv + 1)) !== 0 || (inv & 3) !== 3) return null;
  const host = ip.map((x, i) => x & (255 - mk[i]));
  const zero = host.every((x) => x === 0);
  const ones = host.every((x, i) => x === 255 - mk[i]);
  if (!zero && !ones) return null;
  return isAddr
    ? trText('validate.theNetworkOrBroadcastAddress')`the network or broadcast address of the netmask, which no host can use`
    : trText('validate.aNetmaskThatMakesThe')`a netmask that makes the management address its network or broadcast address`;
}

/*
 * DNS_SERVERS, and the servers the stick has to reach (src/routes.c,
 * server_refusal is the daemon copy). DNS_SERVERS is one to three IPv4
 * literals separated by single spaces, none twice. For every IPv4 literal of
 * DNS_SERVERS, NTP_SERVER and SYSLOG_SERVER (the host part of host:port) the
 * stick needs a way to send to it: inside the primary management subnet, or
 * the second while LAN_ENABLE_IP2 is 1, or covered by the destination of a
 * LAN_ROUTES entry (default covers everything). Never the address of the
 * stick, nor the network or broadcast address of a management subnet. A host
 * name in NTP_SERVER or SYSLOG_SERVER is accepted only while the effective
 * DNS_SERVERS is not empty: the address it resolves to cannot be judged now.
 *
 * Only a write is refused. A later change of routes, addresses or DNS_SERVERS
 * that strands a stored server is not (it could lock the user out of fixing
 * the addresses): serverWarning() says so under the field instead.
 */
const SERVER_KEYS = ['DNS_SERVERS', 'NTP_SERVER', 'SYSLOG_SERVER'];
/* The keys that never reach the daemon in a Save while the image has the
   address trial (save.js): they go to the trial, which stores them only on
   Keep. */
const NET_KEYS = ['LAN_IP_ADDR', 'LAN_SUBNET', 'LAN_ENABLE_IP2', 'LAN_IP_ADDR2', 'LAN_SUBNET2', 'LAN_ROUTES'];
/* Whether the image has the trial; netaddr.js sets it (it imports this file,
   not the other way round). A ctx can say it itself: ctx.trial. */
let trialProbe = () => false;
function setTrialProbe(f) { trialProbe = f; }
const DNS_HELP = trText('validate.oneToThreeIpv4Addresses')`one to three IPv4 addresses separated by single spaces, none twice`;

/* The unusable ranges of a server address: 0.x, loopback, multicast and
   reserved (224 and up). `what` names the kind of server; src/routes.c
   (server_range_refusal) says the same. */
function serverRangeProblem(a, what) {
  const o1 = a >>> 24;
  return o1 === 0 || o1 === 127 || o1 >= 224
    ? trText('validate.cannotBeAUseThe')`${quadText(a)} cannot be a ${what}: use the address of a server on your network` : null;
}

/* The addresses of a DNS_SERVERS string, or a reason it is not a list. */
function dnsListParse(raw) {
  if (raw === '') return { addrs: [] };
  const parts = raw.split(' ');
  if (parts.length > 3) return { why: trText('validate.atMostThreeServers')`at most three servers: ${DNS_HELP}` };
  const addrs = [];
  for (const [n, p] of parts.entries()) {
    const q = quadOf(p);
    if (!q) return { why: trText('validate.entryMustBeAnIpv4')`entry ${n + 1}: must be an IPv4 address (four numbers 0–255 separated by dots, without leading zeros), ${DNS_HELP}` };
    const a = quadNum(q);
    if (addrs.includes(a)) return { why: trText('validate.isListedTwiceMore')`${p} is listed twice: ${DNS_HELP}` };
    addrs.push(a);
  }
  return { addrs };
}
const quadText = (a) => [24, 16, 8, 0].map((s) => (a >>> s) & 255).join('.');

/* The LAN_ROUTES destinations as {dest, mask} numbers, as the daemon reads
   them: none at all when the key is not a valid list (lan_routes_parse). */
function routeCovers(raw) {
  const rows = routesParse(raw);
  if (!rows.length || routesSetProblem(rows)
      || rows.some((r) => Object.keys(routeRowProblems(r)).length)) return [];
  return rows.map((r) => {
    if (r.dest === 'default') return { dest: 0, mask: 0 };
    const [d, l] = r.dest.split('/');
    const len = Number(l);
    return { dest: quadNum(quadOf(d)), mask: len ? (0xffffffff << (32 - len)) >>> 0 : 0 };
  });
}

/* null when the stick can send to the address, else why not. */
function serverReachProblem(a, ctx = defaultCtx) {
  const subs = mgmtSubnets(ctx);
  if (!subs) return null;
  for (const s of subs) {
    if (a === s.ip) return trText('validate.notTheStickItselfIs')`Not the stick itself: ${quadText(a)} is the address of the stick, use the address of a server`;
    if (((a & s.mask) >>> 0) === s.net && (a === s.net || a === ((s.net | ~s.mask) >>> 0))) {
      return trText('validate.isTheNetworkOrBroadcast')`${quadText(a)} is the network or broadcast address of the stick subnet, which no server can have`;
    }
  }
  if (subs.some((s) => ((a & s.mask) >>> 0) === s.net)) return null;
  /* A list the daemon refuses (a bad gateway, a bad entry) routes nothing, in
     the same request or stored: the firmware turns it off. */
  const rv = ctx.get('LAN_ROUTES') || '';
  if (!routesProblem(rv, ctx) && routeCovers(rv).some((c) => ((a & c.mask) >>> 0) === c.dest)) return null;
  return trText('validate.noRouteToUseAn')`No route to ${quadText(a)}: use an address on the stick subnet, or add a static route to it`;
}

/* DNS_SERVERS as it will be after the save: the pending value when it is
   empty or will be accepted, else the stored one (a refused value is not
   written, so a name saved beside it cannot count on it). */
function effectiveDns(ctx = defaultCtx) {
  const v = ctx.get('DNS_SERVERS');
  if (v === '') return '';
  if (v !== undefined && !serverProblem('DNS_SERVERS', v, ctx)) return v;
  return S.VALUES.DNS_SERVERS || '';
}

/* null when the value of one of the three keys is fine, else why not. */
function serverProblem(name, raw, ctx = defaultCtx) {
  if (raw === '') return null;
  let addrs;
  if (name === 'DNS_SERVERS') {
    const l = dnsListParse(raw);
    if (l.why) return l.why;
    addrs = l.addrs;
    /* The firmware drops 0.x, loopback, multicast and reserved entries. */
    for (const a of addrs) {
      const why = serverRangeProblem(a, trText('validate.dnsServer')`DNS server`);
      if (why) return why;
    }
  } else {
    const host = raw.split(':')[0];
    const q = quadOf(host);
    if (!q) {
      return effectiveDns(ctx) ? null
        : trText('validate.aHostNameNeedsA')`A host name needs a DNS server: set DNS servers first, or use an IP address`;
    }
    addrs = [quadNum(q)];
    const bad = serverRangeProblem(addrs[0], name === 'NTP_SERVER' ? trText('validate.timeServer')`time server` : trText('validate.logServer')`log server`);
    if (bad) return bad;
  }
  /* With the trial the daemon judges against the STORED addresses and routes:
     the edited ones are not in the request. So the page does too, and says
     when the edited ones are what would make the server reachable. */
  const trial = ctx.trial !== undefined ? ctx.trial : trialProbe();
  const stored = ctx.stored || ((k) => S.VALUES[k]);
  const judge = trial ? { ...ctx, get: (k) => (NET_KEYS.includes(k) ? stored(k) : ctx.get(k)) } : ctx;
  for (const a of addrs) {
    const why = serverReachProblem(a, judge);
    if (!why) continue;
    if (trial && !serverReachProblem(a, ctx)) {
      return trText('validate.isReachableOnlyThroughThe')`${quadText(a)} is reachable only through the route or address you are editing, which are not stored yet: save them first (Try, then Keep), then save this server`;
    }
    return why;
  }
  return null;
}

/* What the page says under a server field when the stored value would be
   refused now, after a later change of routes, addresses or DNS servers.
   `get` reads the stored values; null when fine. */
function serverWarning(name, get = (k) => S.VALUES[k]) {
  const v = get(name);
  if (!SERVER_KEYS.includes(name) || !v) return null;
  return serverProblem(name, v, { get, trial: false });
}

/*
 * Rules that name one key and a fact about another (src/routes.c, key_refusal,
 * is the daemon's copy):
 *  - OMCI_VEIP_SLOT_ID: omcid takes 2 to 254 and not 128, and logs "ignored"
 *    otherwise; the range in meta.tsv cannot leave a hole in it.
 *  - The second management address must differ from the first while it is on:
 *    network.sh then refuses to add it twice and says so only in a log.
 */
function keyRuleProblem(name, raw, ctx = defaultCtx) {
  if (SERVER_KEYS.includes(name)) return serverProblem(name, raw, ctx);
  if (VLAN_KEYS.includes(name)) return mgmtVlanProblem(name, raw, ctx);
  if (name === 'OMCI_VEIP_SLOT_ID') {
    return /^\d+$/.test(raw) && Number(raw) === 128
      ? trText('validate.slot128IsNotUsable')`slot 128 is not usable: omcid ignores it (2 to 254, not 128)` : null;
  }
  if (!['LAN_IP_ADDR', 'LAN_SUBNET', 'LAN_ENABLE_IP2', 'LAN_IP_ADDR2', 'LAN_SUBNET2'].includes(name)) return null;
  const val = (k, def) => {
    const v = k === name ? raw : ctx.get(k);
    return v === undefined || v === '' ? def : v;
  };
  if (name !== 'LAN_SUBNET' && name !== 'LAN_SUBNET2'
      && val('LAN_ENABLE_IP2', '0') === '1' && val('LAN_IP_ADDR2', '') !== ''
      && val('LAN_IP_ADDR', '192.168.1.1') === val('LAN_IP_ADDR2', '')) {
    return trText('validate.theSameAsTheOther')`the same as the other management address: the second address would silently not be added`;
  }
  /* The static routes keep their gateways inside the management subnets, and
     the firmware turns the routes off when one is not: so an address change
     that leaves a stored gateway outside has to change the routes with it. */
  const routes = ctx.get('LAN_ROUTES');
  if (routes) {
    const subs = mgmtSubnets({ get: (k) => (k === name ? raw : ctx.get(k)) });
    if (subs) {
      const after = { get: (k) => (k === name ? raw : ctx.get(k)) };
      for (const r of routesParse(routes)) {
        if (routeGatewayProblem(r.gw, after)) {
          return trText('validate.theStaticRoutesUseThe')`the static routes use the gateway ${r.gw}, which would no longer be a usable gateway on the management subnet: change the static routes in the same save`;
        }
      }
    }
  }
  return null;
}

/*
 * The management VLAN: MGMT_VLAN (the VID) and MGMT_VLAN_ADDR (the stick address
 * on it). src/mib.c (mgmt_vid_parse, mgmt_cidr_parse) and src/routes.c
 * (mgmt_vlan_refusal) are the daemon copy; odi-oss network.sh (vlan_parse) is
 * what reads them, and turns the VLAN off, saying so only in a log, on
 * anything this refuses.
 *  - MGMT_VLAN: 2 to 4094 with no leading zero; empty or 0 is off.
 *  - MGMT_VLAN_ADDR: a.b.c.d/len, first octet 1 to 223 and not 127, len 8 to
 *    30, a host address of its network (not the network or the broadcast one).
 *  - While the VLAN is on the address is needed, and its network must not
 *    overlap the primary management subnet nor, while LAN_ENABLE_IP2 is 1 and
 *    the second address is usable, the second one.
 */
const VLAN_KEYS = ['MGMT_VLAN', 'MGMT_VLAN_ADDR'];
const VLAN_VID_HELP = trText('validate.aVlanIdFrom2')`a VLAN ID from 2 to 4094, or 0 (or empty) for off`;
const VLAN_ADDR_HELP = trText('validate.anAddressAndPrefixLength')`an address and prefix length like 192.168.40.2/30 (length 8 to 30)`;

/* The VID as a number (0 for off), or null when it is not one. */
function vlanVid(raw) {
  if (raw === '' || raw === '0') return 0;
  if (!/^[1-9]\d{0,3}$/.test(raw)) return null;
  const n = Number(raw);
  return n >= 2 && n <= 4094 ? n : null;
}

/* OMCI_MCAST_VID, read as omcid reads it (cfgstore.c, mcast_vid_load): decimal
   digits only, 1 to 7 characters, the value 2 to 4094; leading zeros are
   allowed (0210 is 210). Empty is off. src/mib.c (mcast_vid_parse) is the
   daemon copy. The VID as a number (0 for off), or null when it is not one. */
const MCAST_VID_HELP = trText('validate.aVlanIdFrom2to')`a VLAN ID from 2 to 4094 in digits (leading zeros allowed, at most 7 characters), or empty for off`;
function mcastVid(raw) {
  if (raw === '') return 0;
  if (!/^[0-9]{1,7}$/.test(raw)) return null;
  const n = Number(raw);
  return n >= 2 && n <= 4094 ? n : null;
}

/* {ip, len, mask} of an address/len value, or {why}. Empty gives null. */
function vlanAddrParse(raw) {
  if (raw === '') return null;
  const m = /^([0-9.]+)\/([1-9]\d?)$/.exec(raw);
  const q = m && quadOf(m[1]);
  if (!q) return { why: trText('validate.mustBe')`must be ${VLAN_ADDR_HELP}` };
  const len = Number(m[2]);
  if (len < 8 || len > 30) return { why: trText('validate.theLengthMustBe8')`the length must be 8 to 30: ${VLAN_ADDR_HELP}` };
  if (q[0] < 1 || q[0] > 223 || q[0] === 127) return { why: trText('validate.notAnAddressTheStick')`not an address the stick can use (it must start with 1–223, not 127)` };
  const mask = (0xffffffff << (32 - len)) >>> 0;
  const ip = quadNum(q);
  if (!((ip & ~mask) >>> 0) || ((ip | mask) >>> 0) === 0xffffffff) {
    return { why: trText('validate.isTheNetworkOrBroadcastaddress')`${raw} is the network or broadcast address of its network, not an address the stick can have` };
  }
  return { ip, len, mask, net: (ip & mask) >>> 0 };
}

/* The management subnets the VLAN address must keep out of, as network.sh
   judges them: the primary one, and the second only while it is on and usable
   (a valid mask and a host address). Null when they cannot be judged:
   /etc/config/lan-ip exists (src/routes.c, mgmt_judgeable). */
function vlanKeepOut(ctx = defaultCtx) {
  if (ctx.lanipOverride !== undefined ? ctx.lanipOverride : S.FW && S.FW.lanip_override) return null;
  const val = (k, d) => {
    const v = ctx.get(k);
    return v === undefined || v === '' ? d : v;
  };
  const sub = (ip, mask) => {
    const a = quadOf(ip);
    const m = quadOf(mask);
    if (!a || !m) return null;
    const mm = quadNum(m);
    return { ip: quadNum(a), len: mm.toString(2).replace(/0/g, '').length, mask: mm, first: a[0] };
  };
  const out = [];
  const one = sub(val('LAN_IP_ADDR', '192.168.1.1'), val('LAN_SUBNET', '255.255.255.0'));
  if (one) out.push({ ...one, what: trText('validate.managementSubnet')`management subnet` });
  const two = val('LAN_ENABLE_IP2', '0') === '1' && sub(val('LAN_IP_ADDR2', ''), val('LAN_SUBNET2', '255.255.255.0'));
  /* network.sh: valid_mask (255 first, ones then zeros, not /31 or /32) and valid_host. */
  const maskOk = (mm) => (mm >>> 24) === 255 && (((~mm) >>> 0) & (((~mm) >>> 0) + 1)) === 0 && (mm & 3) === 0;
  if (two && maskOk(two.mask) && two.first >= 1 && two.first <= 223 && two.first !== 127
      && ((two.ip & ~two.mask) >>> 0) && ((two.ip | two.mask) >>> 0) !== 0xffffffff) {
    out.push({ ...two, what: trText('validate.secondManagementSubnet')`second management subnet` });
  }
  return out;
}

/* Whether `vid` is in a list of VIDs and ranges ("2,100-110"), as the switch
   driver reports the VLANs the OLT provisions for a service (src/mib.c,
   vid_in_list). An entry that is not digits and one dash is skipped. */
function vidInList(list, vid) {
  return String(list || '').split(',').some((e) => {
    const m = /^(\d{1,5})(?:-(\d{1,5}))?$/.exec(e.trim());
    return !!m && vid >= Number(m[1]) && vid <= Number(m[2] === undefined ? m[1] : m[2]);
  });
}

/* null when the VLAN keys, as they will stand after the save, can work, else
   why not. `name` and `raw` are the field being checked. */
function mgmtVlanProblem(name, raw, ctx = defaultCtx) {
  const trial = ctx.trial !== undefined ? ctx.trial : trialProbe();
  const stored = ctx.stored || ((k) => S.VALUES[k]);
  const get = (k) => (k === name ? raw : trial && NET_KEYS.includes(k) ? stored(k) : ctx.get(k));
  const vid = vlanVid(get('MGMT_VLAN') === undefined ? '' : get('MGMT_VLAN'));
  if (!vid) return vlanRoutesProblem(get, ctx);
  /* A VLAN the OLT uses for a service is the service's: the switch would trap
     its frames from the host port and drop them from the PON. */
  const svc = ctx.serviceVids !== undefined ? ctx.serviceVids : S.FW && S.FW.service_vids;
  /* Not the one the stick already keeps out: that is the saved setting, and network.sh leaves it alone. */
  const held = S.FW && S.FW.mgmt_vlan_clash;
  if (vidInList(svc, vid) && vid !== held) return trText('validate.vlanIsUsedByThe')`VLAN ${vid} is used by the OLT for a service: pick another VLAN ID`;
  const addr = vlanAddrParse(get('MGMT_VLAN_ADDR') === undefined ? '' : get('MGMT_VLAN_ADDR'));
  if (!addr || addr.why) {
    return trText('validate.theManagementVlanNeedsIts')`the management VLAN needs its address (${VLAN_ADDR_HELP}): set the address on the management VLAN in the same save, or turn the VLAN off`;
  }
  const clash = vlanOverlap(addr, vlanKeepOut({ ...ctx, get }));
  if (clash) {
    return trText('validate.theAddressOnTheManagement')`the address on the management VLAN overlaps the ${clash.what} ${quadText((clash.ip & clash.mask) >>> 0)}: pick another network`;
  }
  return vlanRoutesProblem(get, ctx);
}

/* The static routes as they will stand after the save, judged with the VLAN
   keys as they will stand: network.sh turns the whole LAN_ROUTES off when a
   gateway or destination stops passing, which removing the VLAN, or moving its
   network, does to an entry that needs it (src/routes.c, vlan_routes_refusal).
   `get` reads the keys of the save; with the address trial the routes are
   the stored ones, as the daemon sees them. Null when fine. */
function vlanRoutesProblem(get, ctx) {
  const raw = get('LAN_ROUTES');
  if (!raw || ctx.noRoutes) return null;
  const why = routesProblem(raw, { ...ctx, get });
  return why ? trText('validate.theStaticRoutesWouldBe')`the static routes would be turned off with this setting (${why}): change or remove those routes first (Static routes, Try, Keep), then this setting` : null;
}

/* What the page says under the VLAN address when the stored keys would be
   turned off now (an address changed after the VLAN was saved). `get` reads
   the stored values; null when fine. */
function mgmtVlanWarning(name, get = (k) => S.VALUES[k]) {
  if (name !== 'MGMT_VLAN_ADDR' || !vlanVid(get('MGMT_VLAN') || '')) return null;
  const why = mgmtVlanProblem(name, get(name) || '', { get, trial: false, noRoutes: true });
  return why ? trText('validate.theSavedManagementVlanIs')`The saved management VLAN is off in the stick now: ${why}` : null;
}

/* What the page says under the VLAN ID while the stick keeps the stored
   management VLAN off because the OLT uses its VID for a service (the driver
   reports it in /api/firmware); null when it is on, off, or not known. */
function mgmtVlanSuspended(name, fw = S.FW) {
  if (name !== 'MGMT_VLAN' || !fw || !fw.mgmt_vlan_clash) return null;
  return trText('validate.suspendedNowTheOltUses')`Suspended now: the OLT uses VLAN ${fw.mgmt_vlan_clash} for a service, so the stick keeps the management VLAN off. The saved setting is kept, and the VLAN comes back by itself when the OLT stops using it. Pick another VLAN ID to use it now.`;
}

/* Whether a connection to `host` (an address of the stick) is over the stored
   management VLAN: it is inside the network of the stored address. */
function onMgmtVlan(host, get = (k) => S.VALUES[k]) {
  if (!vlanVid(get('MGMT_VLAN') || '')) return false;
  const addr = vlanAddrParse(get('MGMT_VLAN_ADDR') || '');
  const q = quadOf(host);
  return !!(addr && !addr.why && q && ((quadNum(q) & addr.mask) >>> 0) === addr.net);
}

/* host or host:port for busybox ntpd -p and syslogd -R (src/mib.c, hostport). */
const HOSTPORT_HELP = trText('validate.mustBeAHostOr')`must be a host or host:port: letters, digits, dots and hyphens, port 1–65535, no spaces or quotes`;
function hostportProblem(raw) {
  const m = /^([A-Za-z0-9.-]+)(?::(\d{1,5}))?$/.exec(raw);
  if (!m || m[1].length > 253 || (m[2] !== undefined && (Number(m[2]) < 1 || Number(m[2]) > 65535))) {
    return HOSTPORT_HELP;
  }
  if (/^[0-9.]+$/.test(m[1])) {
    return quadOf(m[1]) ? null : trText('validate.aNameOfDigitsAnd')`a name of digits and dots must be a whole IPv4 address, like 192.0.2.1`;
  }
  if (!m[1].split('.').every((l) => /^[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/.test(l))) {
    return trText('validate.eachPartOfAName')`each part of a name is 1 to 63 letters, digits or hyphens, and does not start or end with a hyphen`;
  }
  return null;
}

/* The three characters flash refuses, and anything that is not printable. */
const BAD_TEXT = /["<&]/;
function textProblem(raw, max) {
  if (!/^[\x20-\x7e]*$/.test(raw)) return trText('validate.printableAsciiOnlyNoAccents')`printable ASCII only (no accents, tabs or line breaks)`;
  if (BAD_TEXT.test(raw)) return trText('validate.aQuoteOrCannotBe')`a quote, < or & cannot be stored`;
  if (raw.length > max) return trText('validate.atMostCharacters')`at most ${max} characters`;
  return null;
}

/* Keys whose empty value is their default: no LOID, no PLOAM password (stock
   keys), no device name (ODI_DEVICE_NAME, odi-only, empty removes it), the
   first free slot (OMCI_POTS_SLOT_ID, odi-only, empty removes it), no
   time zone (POSIX_TZ_STRING, a stock key; empty is UTC).
   GPON_SN stays required. src/routes.c (empty_ok_key) keeps the same list. */
const EMPTY_OK_KEYS = ['LOID', 'LOID_PASSWD', 'LOID_OLD', 'LOID_PASSWD_OLD', 'GPON_PLOAM_PASSWD', 'ODI_DEVICE_NAME',
  'POSIX_TZ_STRING', 'OMCI_POTS_SLOT_ID'];

function valueProblem(row, raw, ctx = defaultCtx) {
  /* hostport keys (SYSLOG_SERVER, NTP_SERVER), ascii14 (ONU_HW_VERSION),
     ascii4 (ONU_VENDOR_ID) and fixedme (OMCI_FIXED_ME) are odi-only and empty clears them; fwdop
     (RTK_DEVINFO_SPECVER) is a stock key whose empty value is its off state. */
  if (['hostport', 'ascii14', 'ascii4', 'fixedme', 'fwdop', 'routes', 'ipv4list3', 'vlanid', 'mcastvid', 'cidr4host'].includes(row.type) && raw === '') {
    /* Empty clears the key; the VLAN keys still have a rule of their own (an empty address while the VLAN is on). */
    return VLAN_KEYS.includes(row.name) ? keyRuleProblem(row.name, raw, ctx) : null;
  }
  if (EMPTY_OK_KEYS.includes(row.name) && raw === '') return null;
  if (raw === '' || raw === undefined) {
    return trText('validate.cannotBeEmptyThisKey')`cannot be empty — this key needs a value`;
  }
  if (row.type === 'int') {
    if (!/^\d+$/.test(raw)) return trText('validate.mustBeAWholeNumber')`must be a whole number`;
    if (raw.length > 10 || Number(raw) > 4294967295) return trText('validate.atMost429496729510Digits')`at most 4294967295 (10 digits)`;
  }
  if (row.type === 'ipv4' && !quadOf(raw)) {
    return trText('validate.mustBeFourNumbers0')`must be four numbers 0–255 separated by dots, without leading zeros`;
  }
  if (row.type === 'ipv4host' || row.type === 'netmask') {
    /* Four numbers, no leading zeros (busybox ifconfig reads 010 as octal). */
    const oct = raw.split('.');
    if (oct.length !== 4 || !oct.every((o) => /^(0|[1-9]\d{0,2})$/.test(o) && Number(o) <= 255)) {
      return trText('validate.mustBeFourNumbers0')`must be four numbers 0–255 separated by dots, without leading zeros`;
    }
    const n = oct.map(Number);
    if (row.type === 'ipv4host' && (n[0] < 1 || n[0] > 223 || n[0] === 127)) {
      return trText('validate.notAnAddressTheStick')`not an address the stick can use (it must start with 1–223, not 127)`;
    }
    if (row.type === 'netmask') {
      const m = ((n[0] << 24) | (n[1] << 16) | (n[2] << 8) | n[3]) >>> 0;
      const inv = (~m) >>> 0;
      if ((inv & (inv + 1)) !== 0 || n[0] !== 255 || (m & 3) !== 0) {
        return trText('validate.notANetmaskTheStick')`not a netmask the stick can use: ones then zeros, from /8 to /30 (255.255.255.0)`;
      }
    }
    const pairBad = hostMaskProblem(row.name, raw, ctx);
    if (pairBad) return pairBad;
  }
  if (row.type === 'hostport') {
    const bad = hostportProblem(raw);
    if (bad) return bad;
  }
  if (row.type === 'ascii14' && !/^[\x20-\x7e]{1,14}$/.test(raw)) {
    return trText('validate.atMost14PrintableAscii')`at most 14 printable ASCII characters`;
  }
  if (row.type === 'ascii14' && /["<&]/.test(raw)) {
    return trText('validate.aQuoteOrCannotBe')`a quote, < or & cannot be stored`;
  }
  if (row.type === 'ascii4' && !/^[\x20-\x7e]{4}$/.test(raw)) {
    return trText('validate.exactly4PrintableAsciiCharacters')`exactly 4 printable ASCII characters`;
  }
  if (row.type === 'ascii4' && /["<&]/.test(raw)) {
    return trText('validate.aQuoteOrCannotBe')`a quote, < or & cannot be stored`;
  }
  if (row.type === 'tzstr') {
    /* The same rule as tz.sh on the stick and tzstr in src/mib.c. */
    if (/[^A-Za-z0-9+,./:-]/.test(raw)) {
      return trText('validate.onlyLettersDigitsAndAre')`only letters, digits and + - , . / : are allowed (no spaces; write the zone name as letters, not as <-03>)`;
    }
    if (raw.length > 64) return trText('validate.atMost64Characters')`at most 64 characters`;
    if (!/^[A-Za-z]{3,}[-+]?[0-9]/.test(raw)) {
      return trText('validate.startWithAZoneName')`start with a zone name of three or more letters, then the offset, for example ICT-7`;
    }
  }
  if (row.type === 'fixedme') return fixedMeProblem(raw);
  if (row.type === 'routes') return routesProblem(raw, ctx);
  if (row.type === 'ipv4list3') {
    const l = dnsListParse(raw);
    if (l.why) return l.why;
  }
  if (row.type === 'vlanid' && vlanVid(raw) === null) return trText('validate.mustBe')`must be ${VLAN_VID_HELP}`;
  if (row.type === 'mcastvid' && mcastVid(raw) === null) return trText('validate.mustBe')`must be ${MCAST_VID_HELP}`;
  if (row.type === 'cidr4host') {
    const a = vlanAddrParse(raw);
    if (a && a.why) return a.why;
  }
  if (row.type === 'fwdop') return fwdopProblem(raw);
  if (row.type === 'mac' && !/^[0-9a-fA-F]{12}$/.test(raw)) {
    return trText('validate.mustBe12HexDigits')`must be 12 hex digits, no separators`;
  }
  if (row.type === 'elanmac' && !/^[0-9a-fA-F]{12}$/.test(raw)) {
    return trText('validate.mustBe12HexDigits')`must be 12 hex digits, no separators`;
  }
  if (row.type === 'elanmac' && (parseInt(raw[1], 16) & 1)) {
    return trText('validate.aMulticastAddressTheSecond')`a multicast address (the second digit must be even); the stick cannot use it`;
  }
  if (row.type === 'elanmac' && /^0+$/.test(raw)) return trText('validate.allZerosIsNotAn')`all zeros is not an address`;
  if (row.type === 'gponsn' && SN_HEX16.test(snBare(raw)) && !snFromHex(raw)) {
    return trText('validate.as16HexDigitsThe')`as 16 hex digits, the first eight must be the codes of four printable characters`;
  }
  if (row.type === 'gponsn' && !SN_FORM.test(raw)) {
    return trText('validate.fourCharactersOfVendorId')`four characters of vendor id and eight hex digits, 12 in all`;
  }
  if (row.type === 'gponsn' && /["<&]/.test(raw)) return trText('validate.aQuoteOrCannotBe')`a quote, < or & cannot be stored`;
  if (row.type === 'hex20' && !/^[0-9a-fA-F]{20}$/.test(raw)) {
    return trText('validate.mustBeExactly20Hex')`must be exactly 20 hex digits (10 bytes)`;
  }
  const strN = /^str(\d+)$/.exec(row.type);
  if (strN) {
    const bad = textProblem(raw, Number(strN[1]));
    if (bad) return bad;
  }
  if (row.type === 'string') {
    const bad = textProblem(raw, 255);
    if (bad) return bad;
  }
  if (row.type === 'hex32' && !/^[0-9a-fA-F]{32}$/.test(raw)) {
    return trText('validate.mustBe32HexDigits')`must be 32 hex digits`;
  }
  if (row.type === 'hexascii' && !/^([0-9a-fA-F]{2})+$/.test(raw)) {
    return trText('validate.mustBeHexAWhole')`must be hex, a whole number of bytes`;
  }

  const m = S.META[row.name];
  const rule = keyRuleProblem(row.name, raw, ctx);
  if (rule) return rule;
  if (m && m.options) {
    const allowed = m.options.split('|').map((p) => p.slice(0, p.indexOf('=')));
    if (!allowed.includes(raw)) return trText('validate.notOneOf')`not one of: ${allowed.join(', ')}`;
  }
  return rangeBad(row, raw);
}

/*
 * The serial number written out in hex: 16 digits, the vendor id as the codes
 * of its four characters. That is how the label of an ISP modem and some
 * customer portals give it ("modem ID"), often in groups. The stick stores
 * four characters and eight hex digits, the form the gponsn verb takes, so
 * the fields turn the one into the other as it is typed and the stored form
 * never changes.
 *
 * snFromHex() gives the stored form, or null for anything that is not 16 hex
 * digits whose first four bytes are characters the stick can store.
 * snToHex() is the way back, for the line under the field.
 */
const SN_FORM = /^[\x21-\x7e]{4}[0-9a-fA-F]{8}$/;
const SN_HEX16 = /^[0-9a-fA-F]{16}$/;
const snBare = (text) => String(text).replace(/[\s:.-]/g, '');
function snFromHex(text) {
  const h = snBare(text);
  if (!SN_HEX16.test(h)) return null;
  const vendor = hexAscii(h.slice(0, 8));
  if (vendor === null || !/^[\x21-\x7e]{4}$/.test(vendor) || /["<&]/.test(vendor)) return null;
  return vendor + h.slice(8);
}
function snToHex(sn) {
  if (!SN_FORM.test(String(sn))) return null;
  return ([...sn.slice(0, 4)].map((c) => c.charCodeAt(0).toString(16).padStart(2, '0')).join('') + sn.slice(4)).toUpperCase();
}

/*
 * Some keys hold the hex of an ASCII string — GPON_PLOAM_PASSWD keeps
 * "1234567890" as 31323334353637383930. Show the readable form, keeping the hex
 * alongside since that is what the device stores and what you would type back.
 *
 * Driven by the schema type, never sniffed: INT1 holds 2147483647, which is
 * valid hex decoding to '!GH6G', so a heuristic would mangle plain integers.
 * A PLOAM password is 10 arbitrary octets by standard and is not required to be
 * printable, so a value that is not stays hex.
 */
function hexAscii(hex) {
  if (!hex) return null;
  if (hex.length % 2 || /[^0-9a-fA-F]/.test(hex)) return null;
  let out = '';
  for (let i = 0; i < hex.length; i += 2) {
    const c = parseInt(hex.slice(i, i + 2), 16);
    if (c < 0x20 || c > 0x7e) return null;
    out += String.fromCharCode(c);
  }
  return out;
}

function validateInput(row, input) {
  /* Only mark what the user is actually proposing. A value the device already
     holds that falls outside its option list is shown as it is, not scolded. */
  const bad = EDITS.has(row.name) ? valueProblem(row, input.value) : null;
  input.classList.toggle('invalid', !!bad);
  setAttr(input, 'title', bad || '');
  /* The same words under the field, where the row has a place for them
     (config.js renderValue), tied to the field for a screen reader. */
  if (input.why) {
    setText(input.why, bad || '');
    input.why.hidden = !bad;
    if (bad) {
      input.setAttribute('aria-invalid', 'true');
      input.setAttribute('aria-describedby', input.why.id);
    } else {
      input.removeAttribute('aria-invalid');
      input.removeAttribute('aria-describedby');
    }
  }
  return !bad;
}

/* Every queued edit that the daemon would refuse, as [name, why] pairs. */
function invalidEdits() {
  const out = [];
  for (const [name, v] of EDITS) {
    const row = S.SCHEMA.find((r) => r.name === name);
    /* The page does not offer a key the firmware ignores; an edit to one can
       only be left over, and is refused rather than saved for nothing. */
    const unmet = row && dependsUnmet(row);
    const why = unmet ? trText('validate.ignoredByTheFirmwareUnless')`ignored by the firmware unless ${joined(unmet, trText('common.and')` and `)}`
      : row && valueProblem(row, v);
    if (why) out.push([name, why]);
  }
  return [...out, ...vlanPickProblems()];
}

/* What a choice on Config > VLAN with edits still lacks. The daemon takes the
   keys one by one, as a restore in parts has to pass, so only the page sees
   that they do not fit. */
function vlanPickProblems() {
  if (!S.VLAN_PICK || ![...EDITS.keys()].some((k) => VLAN_SET.includes(k))) return [];
  const id = S.VLAN_PICK;
  const v = vlanNow();
  const out = [];
  const adds = id === 'stick' || id === 'both';
  /* A stored number is no edit, so nothing else judges it: the factory store
     holds 65535, which the stick would put on every frame. */
  const vid = (k, low) => /^\d+$/.test(v[k] || '') && Number(v[k]) >= low && Number(v[k]) <= 4094;
  if (adds && !EDITS.has('VLAN_MANU_TAG_VID') && !vid('VLAN_MANU_TAG_VID', 1)) out.push(['VLAN_MANU_TAG_VID', trText('validate.typeTheVlanTheStick')`type the VLAN the stick adds, 1 to 4094`]);
  if (twoTags(id) && !vid('VLAN_MANU_OUTER_VID', 2)) {
    if (!EDITS.get('VLAN_MANU_OUTER_VID')) out.push(['VLAN_MANU_OUTER_VID', trText('validate.typeTheOuterVlan2')`type the outer VLAN, 2 to 4094`]);
  }
  else if (id === 'both' && Number(v.VLAN_MANU_OUTER_VID) === Number(v.VLAN_MANU_TAG_VID)) {
    out.push(['VLAN_MANU_OUTER_VID', trText('validate.theOuterVlanHasTo')`the outer VLAN has to differ from the inner one`]);
  }
  return out;
}

/*
 * The inputs that are not config keys. Each mirrors the rule of the same name
 * in src/routes.c, src/omci.c or src/http.c, and scripts/fixtures/
 * validation-vectors.tsv holds the accepted and refused examples that both
 * layers are checked against, so the two cannot drift apart unnoticed.
 */

/* The sign-in for this page (set_credential in src/http.c). `again` is the
   repeat field; the daemon never sees it. */
function passwordProblem(user, pass, again) {
  if (user === '') return trText('validate.theUsernameMustBe1')`the username must be 1 to 64 characters`;
  if (user.includes(':')) return trText('validate.theUsernameCannotContainA')`the username cannot contain a colon`;
  if (/[^\x21-\x7e]/.test(user)) return trText('validate.theUsernameMustBePrintable')`the username must be printable, with no spaces`;
  if (user.length > 64) return trText('validate.theUsernameMustBe1')`the username must be 1 to 64 characters`;
  if (/[^\x20-\x7e]/.test(pass)) return trText('validate.thePasswordMustBePrintable')`the password must be printable ASCII`;
  if (pass.length < 4 || pass.length > 128) return trText('validate.thePasswordMustBe4')`the password must be 4 to 128 characters`;
  if (again !== undefined && again !== pass) return trText('validate.theTwoPasswordsAreNot')`the two passwords are not the same`;
  return null;
}

/* One OpenSSH public key line (sshkey_refusal in src/routes.c). `existing` is
   the lines already on the stick, for the duplicate. */
const SSH_TYPES = ['ssh-ed25519', 'ssh-rsa', 'ecdsa-sha2-nistp256', 'ecdsa-sha2-nistp384',
  'ecdsa-sha2-nistp521', 'sk-ssh-ed25519@openssh.com', 'sk-ecdsa-sha2-nistp256@openssh.com'];
const SSH_SHAPE = trText('validate.notAnOpensshPublicKey')`not an OpenSSH public key line: paste the whole contents of the .pub file, TYPE BLOB and an optional comment, one line (ssh-ed25519, ssh-rsa, ecdsa-sha2-nistp256/384/521 or an sk- type)`;
function sshKeyProblem(line, existing = []) {
  if (line.length > 1000) return trText('validate.aKeyLineIsAt')`a key line is at most 1000 characters; a public key is far shorter, so this is not one`;
  if (/[^\x20-\x7e]/.test(line)) {
    return trText('validate.aKeyIsOneLine')`a key is one line of printable text; remove the line breaks and anything that is not plain text`;
  }
  const sp = line.indexOf(' ');
  const type = sp < 0 ? line : line.slice(0, sp);
  if (sp < 0 || !SSH_TYPES.includes(type)) return SSH_SHAPE;
  const blob = line.slice(sp + 1).split(' ')[0];
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(blob) || blob.length < 68 || blob.length % 4) return SSH_SHAPE;
  let bytes;
  try { bytes = atob(blob); } catch (e) { return SSH_SHAPE; }
  /* A run of length-prefixed strings, the type name first (RFC 4253, 6.6):
     it must add up exactly and name the type it was declared with. */
  let pos = 0;
  let fields = 0;
  while (pos < bytes.length) {
    if (pos + 4 > bytes.length) return SSH_SHAPE;
    const l = (bytes.charCodeAt(pos) * 16777216) + (bytes.charCodeAt(pos + 1) << 16)
      + (bytes.charCodeAt(pos + 2) << 8) + bytes.charCodeAt(pos + 3);
    pos += 4;
    if (!l || l > bytes.length - pos) return SSH_SHAPE;
    if (!fields) {
      if (l !== type.length) return SSH_SHAPE;
      if (bytes.slice(pos, pos + l) !== type) {
        return trText('validate.theKeySaysOneType')`the key says one type outside and another inside; paste the line as ssh-keygen printed it`;
      }
    }
    pos += l;
    fields += 1;
  }
  if (fields < 2) return SSH_SHAPE;
  if (existing.some((l) => { const f = String(l).split(' '); return f[0] === type && f[1] === blob; })) {
    return trText('validate.thatKeyIsAlreadyIn')`that key is already in the list`;
  }
  return null;
}

/* A host name for confd.hosts (host_name_refusal in src/http.c). `existing` is
   the names already listed, for the duplicate; the case does not matter, the
   stick keeps the name in lower case. */
const HOST_NAME_MAX = 120;
const HOSTS_MAX_NAMES = 16;
const HOST_SUFFIXES = ['.local', '.lan', '.localdomain', '.home.arpa', '.internal', '.localhost', '.home'];
function hostNameProblem(raw, existing = []) {
  const name = String(raw).toLowerCase();
  if (!name) return trText('validate.enterAHostNameLike')`enter a host name, like stick.example.net`;
  if (name.length > HOST_NAME_MAX) return trText('validate.aHostNameIsAt')`a host name is at most 120 characters`;
  if (/[[\]]/.test(name)) return trText('validate.anIpAddressIsAlways')`an IP address is always answered and is not listed; list a name`;
  if (/[*?]/.test(name)) return trText('validate.noWildcardsListEachName')`no wildcards: list each name in full`;
  if (name.includes(':')) return trText('validate.noPortListTheName')`no port: list the name alone, it is answered on any port`;
  if (/[^a-z0-9.-]/.test(name)) return trText('validate.aHostNameHasLetters')`a host name has letters, digits, hyphens and dots only, no spaces`;
  const labels = name.split('.');
  if (labels.slice(0, -1).some((l) => !l) || (!labels[0] && labels.length > 1)) {
    return trText('validate.aHostNameHasNo')`a host name has no empty part: no leading dot, no two dots in a row`;
  }
  if (labels.some((l) => l.startsWith('-') || l.endsWith('-'))) {
    return trText('validate.aPartOfAHost')`a part of a host name cannot start or end with a hyphen`;
  }
  if (labels.some((l) => l.length > 63)) return trText('validate.aPartOfAHostname')`a part of a host name (between dots) is at most 63 characters`;
  if (!labels[labels.length - 1]) return trText('validate.noTrailingDotWriteThe')`no trailing dot: write the name without the final dot`;
  if (labels.length < 2) return trText('validate.aNameWithoutADot')`a name without a dot is already answered; list a full name like stick.example.net`;
  if (/^[0-9]+$/.test(labels[labels.length - 1])) {
    return trText('validate.anIpAddressIsAlways')`an IP address is always answered and is not listed; list a name`;
  }
  if (HOST_SUFFIXES.some((x) => name.endsWith(x))) {
    return trText('validate.namesEndingInLocalLan')`names ending in .local, .lan, .home.arpa and similar are already answered`;
  }
  if (existing.some((l) => String(l).toLowerCase() === name)) return trText('validate.thatNameIsAlreadyIn')`that name is already in the list`;
  if (existing.length >= HOSTS_MAX_NAMES) return trText('validate.theListIsFullAt')`the list is full: at most 16 names; remove one first`;
  return null;
}

/* The address a ping goes to (/api/ping): one a host can have, not a name. */
function pingProblem(host) {
  const q = quadOf(host);
  if (!q || q[0] < 1 || q[0] > 223 || q[0] === 127) {
    return trText('validate.anIpv4AddressLike192')`an IPv4 address like 192.168.1.254, and only an address (no name, no leading zeros)`;
  }
  return null;
}

/* The MIB browser (/api/omci): a class id or table name, and a 16-bit entity. */
function meProblem(me) {
  if (!/^[A-Za-z0-9_]{1,39}$/.test(me)) return trText('validate.aClassId1To')`a class id (1 to 65535) or a table name: letters, digits and _`;
  if (/^\d+$/.test(me) && (Number(me) < 1 || Number(me) > 65535)) return trText('validate.aClassIdIs1')`a class id is 1 to 65535`;
  return null;
}
function entityProblem(entity) {
  if (entity === '') return null;
  return /^(0[xX])?[0-9a-fA-F]{1,4}$/.test(entity) ? null : trText('validate.anEntityIdIsHex')`an entity id is hex, up to 4 digits (0 to ffff), or empty for all`;
}

/* The firmware upload: the same ceiling as UPLOAD_MAX in src/confd.h (make
   check compares them), and the tar header the daemon looks for. */
const UPLOAD_MAX = 6 * 1024 * 1024;
function uploadSizeProblem(size) {
  if (!size) return trText('validate.thatFileIsEmpty')`that file is empty`;
  if (size > UPLOAD_MAX) return trText('validate.anImageIsAFew')`an image is a few MB; this is ${(size / 1048576).toFixed(1)} MiB, and the limit is 6 MiB`;
  return null;
}
function tarProblem(head) {
  const u = head instanceof Uint8Array ? head : new Uint8Array(head);
  const magic = String.fromCharCode(...u.slice(257, 262));
  return u.length >= 512 && u[0] && magic === 'ustar'
    ? null : trText('validate.thatIsNotATar')`that is not a tar archive; an image is the .tar that make image builds`;
}

/* A backup is the `flash all` dump, tens of KB. */
const RESTORE_MAX = 1024 * 1024;
function restoreSizeProblem(size) {
  return size > RESTORE_MAX ? trText('validate.aBackupIsAFew')`a backup is a few tens of KB; this file is ${(size / 1048576).toFixed(1)} MiB` : null;
}

export {
  rangeBad, valueProblem, hostMaskProblem, keyRuleProblem, hostportProblem, hexAscii, snFromHex, snToHex, validateInput, invalidEdits, vlanPickProblems,
  passwordProblem, sshKeyProblem, hostNameProblem, pingProblem, meProblem, entityProblem, uploadSizeProblem, tarProblem,
  restoreSizeProblem, UPLOAD_MAX, RESTORE_MAX,
  mgmtVlanProblem, mgmtVlanWarning, mgmtVlanSuspended, vidInList, onMgmtVlan, vlanVid, vlanAddrParse, VLAN_KEYS,
  serverProblem, serverWarning, setTrialProbe, NET_KEYS, dnsListParse, serverReachProblem, SERVER_KEYS,
  routesParse, routesSerialise, routeRowProblems, routesSetProblem, routeGatewayProblem, routeDestProblem, routesProblem, mgmtSubnets, ROUTES_MAX,
  fwdopProblem, fixedMeRowProblem, fixedMeRowProblems, fixedMeSetProblem, fixedMeParse, fixedMeSerialise, FME_MAX_ENTRIES,
};
