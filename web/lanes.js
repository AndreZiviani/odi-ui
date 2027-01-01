/*
 * The service lanes: what happens to the VLAN tags of each service between the
 * fibre and the router, one lane a service, and what to set on the router.
 *
 * Read from the rules omcid installed (`omcicli services`), not worked out
 * from the MIB: the MIB says what the OLT asked for, and a manual tag, a
 * refused table or a setting can make the stick do something else. The fields
 * are described in odi-oss docs/TOOLS.md, Installed VLAN rules. The rule this
 * page shares with services.js holds here too: never invent a meaning. A rule
 * whose fields do not settle what it does is shown as printed, and what the
 * list leaves out (the priority or the frame type a rule compares) is said to
 * be left out.
 *
 * buildLanes() and laneWords() are pure, so scripts/web-check.mjs drives them.
 * The rates are the one thing that moves: see takeFlows().
 * This view shows only. The router cell (.lane-router) is the last one of a
 * lane, a column of its own: a control that changes how a service is handed
 * over goes at its end.
 */

import { joined, ending, phrase, trText, setText, setAttr } from './i18n.js';
import { el, bitrate } from './dom.js';

const isVid = (v) => /^\d{1,4}$/.test(v || '') && Number(v) < 4096;

/* The tags of one side, [outer, inner], each null for no tag, a VLAN id as
   text, or '*' for a tag whose VLAN the rule does not name. undefined for a
   field the rule does not settle. */
const tagOf = (v) => (v === 'none' ? null : v === 'tagged' ? '*' : isVid(v) ? String(Number(v)) : undefined);

/*
 * One line of the list as { kind, wan, pon }, or null when it does not say
 * enough. `kind`:
 *   every  all frames, as they come (rule_gen 0 compares nothing)
 *   any    tagged frames of any VLAN, as they come (rule_gen 2, and 3, which
 *          compares the priority alone)
 *   tags   the tags of the two sides
 *   drop   frames of one VLAN, discarded
 * rule_gen 4 compares the VLAN id and not whether there is a tag outside it,
 * so its outer `?` is a field it does not look at, not one that is missing. So
 * does the way back of such a rule on a GEM port that takes none of its
 * priorities, a rule_gen 7 one (odi-oss evtocd_fallback_ds()): the other rules
 * of rule_gen 7 always say whether there is an outer tag.
 */
function readRule(r) {
  if (!['1', '2', '3'].includes(r.dir) || r.state === 'pending') return null;
  const wan = [tagOf(r.wan_outer), tagOf(r.wan_inner)];
  const pon = [tagOf(r.pon_outer), tagOf(r.pon_inner)];
  const pass = r.outer_action === 'pass' && r.inner_action === 'pass';

  if (r.kind === 'drop') {
    const vid = r.dir === '1' ? wan[1] : r.dir === '2' ? pon[1] : undefined;
    return vid && vid !== '*' ? { kind: 'drop', wan: [null, r.dir === '1' ? vid : null], pon: [null, r.dir === '2' ? vid : null] } : null;
  }
  if (r.kind !== 'forward') return null;
  if (r.rule_gen === '0' && pass) return { kind: 'every', wan: [], pon: [] };
  if ((r.rule_gen === '2' || r.rule_gen === '3') && pass && wan[1] === '*' && pon[1] === '*')
    return { kind: 'any', wan: [null, '*'], pon: [null, '*'] };
  if ((r.rule_gen === '4' || (r.rule_gen === '7' && r.dir === '2')) && pass && r.wan_outer === '?' && r.pon_outer === '?') {
    if (wan[1] === '*' && pon[1] === '*') return { kind: 'any', wan: [null, '*'], pon: [null, '*'] };
    wan[0] = pon[0] = null;
  }
  if ([...wan, ...pon].includes(undefined)) return null;
  return { kind: 'tags', wan, pon };
}

const same = (a, b) => a[0] === b[0] && a[1] === b[1];
const bare = (t) => t[0] === null && t[1] === null;

/*
 * The lanes of a rule list. `ctx`:
 *   mcast   GEM ports the MIB calls multicast (a Set), or null when not read
 *   pri     ids of the rules that compare a priority (a Set), or null
 *   limits  the upload limit the OLT set, bytes/s by GEM port (a Map, null for
 *           one that could not be read), or null
 *   values  the stored settings
 * Several rules make one lane when both sides carry the same tags: the two
 * directions of a class 171 entry are two rules, and so is each GEM port a
 * priority mapper spreads a service over.
 *
 * A lane: { kind, wan, pon, mcast, up, down (Sets of GEM ports), hasUp,
 * hasDown, rows, outerOnly, vid0, eapol, byPri, split, noQueue, limits,
 * kbit (the limits may be in kbit/s) }; kind 'unread'
 * keeps the row.
 */
function buildLanes(rows, ctx = {}) {
  const values = ctx.values || {};
  let lanes = [];
  const by = new Map();

  for (const r of rows) {
    const rule = readRule(r);
    if (!rule) {
      lanes.push({ kind: 'unread', rows: [r] });
      continue;
    }
    const mcast = !!ctx.mcast && ctx.mcast.has(r.ds_gem);
    const key = JSON.stringify([rule, mcast, r.state]);
    let l = by.get(key);
    if (!l) {
      l = { ...rule, mcast, state: r.state, up: new Set(), down: new Set(), hasUp: false, hasDown: false, rows: [], noQueue: [] };
      by.set(key, l);
      lanes.push(l);
    }
    l.rows.push(r);
    if (r.dir !== '2') {
      l.hasUp = true;
      if (isVid(r.us_gem)) l.up.add(r.us_gem);
      /* tcont_me is the upload queue omcid programmed for the GEM port. */
      if (r.state === 'live' && l.kind !== 'drop' && isVid(r.us_gem) && r.tcont_me === '?' && !l.noQueue.includes(r.us_gem)) l.noQueue.push(r.us_gem);
    }
    if (r.dir !== '1') {
      l.hasDown = true;
      if (isVid(r.ds_gem)) l.down.add(r.ds_gem);
    }
  }

  const drop = (l) => { lanes = lanes.filter((x) => x !== l); };
  const merge = (into, l) => {
    l.up.forEach((g) => into.up.add(g));
    l.down.forEach((g) => into.down.add(g));
    into.rows.push(...l.rows);
    into.noQueue.push(...l.noQueue.filter((g) => !into.noQueue.includes(g)));
    drop(l);
  };
  const uni = (l) => l.kind === 'tags' && !l.mcast;
  /* The way back of a rule that leaves two tags compares the outer one and
     says only `tagged` of the inner one (odi-oss evtocd_plan_ds()), for each
     inner VLAN of the way up. It belongs to every lane it undoes. */
  const undoes = (d, u) => d.pon[1] === '*' && d.pon[0] !== null && d.pon[0] === u.pon[0] && isVid(u.pon[1]) && d.wan[0] === u.wan[0]
    && (d.wan[1] === u.wan[1] || (d.wan[1] === '*' && u.wan[1] === u.pon[1]));
  for (const d of lanes.filter((x) => uni(x) && !x.hasUp)) {
    const ups = lanes.filter((u) => uni(u) && !u.hasDown && u.state === d.state && undoes(d, u));
    for (const u of ups) { u.hasDown = u.outerOnly = true; merge(u, d); }
  }
  const adds = lanes.filter((l) => uni(l) && l.hasUp && bare(l.wan) && !bare(l.pon));

  /* An OLT that tags untagged frames often has the same rule for frames with
     a tag of VLAN 0, a priority and no VLAN: one service, said once. */
  for (const l of lanes.filter((x) => uni(x) && x.wan[0] === null && x.wan[1] === '0')) {
    const t = adds.find((x) => same(x.pon, l.pon) && x.state === l.state);
    if (t) { t.vid0 = true; merge(t, l); }
  }
  /* Several GEM ports, picked by priority: proven when every rule that takes
     the same frames to more than one of them compares a priority. */
  for (const l of lanes.filter((x) => x.kind !== 'unread' && x.up.size > 1)) {
    const at = new Map();
    for (const r of l.rows.filter((x) => x.dir !== '2')) {
      const k = r.wan_outer + ' ' + r.wan_inner;
      at.set(k, [...(at.get(k) || []), r]);
    }
    l.byPri = !!ctx.pri && [...at.values()].every((g) => new Set(g.map((r) => r.us_gem)).size < 2 || g.every((r) => ctx.pri.has(r.id)));
  }
  /* VLAN_EAPOL_UNTAGGED puts rules of its own beside the one that tags the
     untagged frames, on its GEM port: untagged frames both ways, and VLAN 0
     untagged down. The list does not print the frame type they compare, so
     they are read as that only while the setting is on. */
  if (values.VLAN_EAPOL_UNTAGGED === '1') {
    const gen = (l) => l.rows.every((r) => r.rule_gen === '7');
    const e = lanes.find((l) => uni(l) && gen(l) && l.hasUp && l.hasDown && bare(l.wan) && bare(l.pon));
    const t = e && adds.find((x) => [...e.up].every((g) => x.up.has(g)));
    if (t) {
      t.eapol = true;
      merge(t, e);
      const z = lanes.find((l) => uni(l) && gen(l) && !l.hasUp && bare(l.wan) && l.pon[0] === null && l.pon[1] === '0');
      if (z) merge(t, z);
    }
  }

  /* Two lanes for the same frames of one side: what tells them apart is not
     in the list. */
  const clash = (a, b) => a !== b && a.kind !== 'unread' && b.kind !== 'unread' && !a.mcast && !b.mcast
    && ['tags', 'drop'].includes(a.kind) && ['tags', 'drop'].includes(b.kind)
    && ((a.hasUp && b.hasUp && same(a.wan, b.wan)) || (a.hasDown && b.hasDown && same(a.pon, b.pon)));
  /* One limit too large to be in kbit/s shows that this OLT does not write them so. */
  const kbit = !!ctx.limits && [...ctx.limits.values()].every((b) => b < KBIT_LIKE);
  for (const l of lanes) {
    l.kbit = kbit;
    l.split = lanes.some((o) => clash(l, o));
    l.limits = ctx.limits && l.up && l.kind !== 'drop' ? [...l.up].filter((g) => ctx.limits.has(g)).map((g) => [g, ctx.limits.get(g)]) : [];
  }

  const rank = (l) => (l.kind === 'unread' ? 5 : l.kind === 'drop' ? 4 : l.mcast ? 3 : !l.hasUp ? 2 : l.kind === 'tags' ? 0 : 1);
  return lanes.map((l, i) => [l, i]).sort((a, b) => rank(a[0]) - rank(b[0]) || a[1] - b[1]).map((x) => x[0]);
}

const vlan = (v) => (v === '*' ? trText('lanes.anyVlan')`any VLAN` : trText('lanes.vlan')`VLAN ${v}`);
const list = (t) => t.filter((v) => v !== null && v !== undefined);
/* A tag of VLAN 0 is a priority and no VLAN: nothing to set on a router. */
const zero = (t) => t[0] === null && t[1] === '0';
const words = (t) => (list(t).length ? joined(list(t).map(vlan), trText('lanes.outside')` outside `) : trText('delivery.untagged')`untagged`);

/* What the stick does to go from the tags of one side to those of the other. */
function change(from, to) {
  const off = [];
  const on = [];
  for (const i of [0, 1]) {
    if (from[i] === to[i]) continue;
    if (from[i] !== null) off.push(from[i]);
    if (to[i] !== null) on.push(to[i]);
  }
  const say = (a) => joined(a.map(vlan), trText('common.and')` and `);
  if (!off.length && !on.length) return trText('lanes.passesAsIs')`passes as is`;
  return !off.length ? trText('lanes.adds')`adds ${say(on)}` : !on.length ? trText('lanes.removes')`removes ${say(off)}` : trText('lanes.replacesWith')`replaces ${say(off)} with ${say(on)}`;
}

/* Who chose the tag a lane adds to untagged frames, '' when that is not
   certain. rule_gen 5 is the rule of the manual tag and also of the one class
   171 or 78 shape built the same way, so the stored settings decide; with the
   VLAN of the setting on the line and the mode of the OLT stored, a change
   may be waiting for its apply. */
function tagSource(l, v) {
  if (!l.hasUp || !bare(l.wan) || bare(l.pon) || v.VLAN_CFG_TYPE === undefined) return '';
  const own = l.rows.some((r) => r.rule_gen === '5' && r.dir === '3') && l.pon[1] === String(Number(v.VLAN_MANU_TAG_VID));
  if (v.VLAN_CFG_TYPE === '1') return own && v.VLAN_MANU_MODE === '1' ? trText('lanes.theTagIsYourSetting')`The tag is your setting in Config, VLAN.` : '';
  return own ? '' : trText('lanes.theTagComesFromThe')`The tag comes from the OLT.`;
}

/* Bytes/s in Mbit/s. */
const mbit = (b) => {
  const m = b / 125000;
  return Number(m < 1 ? m.toPrecision(2) : m.toFixed(m < 100 ? 1 : 0)) + ' Mbit/s';
};
/* A limit under this may be in kbit/s: read that way it is one a GPON OLT
   would set, up to 2.5 Gbit/s. */
const KBIT_LIKE = 2500000;

/* The upload limit the OLT set on the GEM ports of a lane. */
function limitWords(l) {
  const known = l.limits.filter((x) => x[1] !== null);
  if (!known.length) return trText('lanes.theOltNamesAnUpload')`The OLT names an upload limit for this service, which could not be read.`;
  const say = (b) => joined([mbit(b), l.kbit ? trText('lanes.orIfItWroteKbit')` (or ${mbit(b * 125)}, if it wrote kbit/s)` : '']);
  const values = [...new Set(known.map((x) => x[1]))];
  /* With the GEM port: another lane may use the same one, and then share its limit. */
  return trText('lanes.uploadLimitSetByThe')`Upload limit set by the OLT: ${joined(values.map((b) => trText('lanes.onGemPort')`${say(b)} on GEM port ${known.filter((x) => x[1] === b).map((x) => x[0]).join(', ')}`), '; ')}.`;
}

/*
 * Who applies those limits, said once for all lanes; '' without one. omcid does
 * only with OMCI_GEM_US_RATE on, and reads that key when the OLT sets up the
 * queues, so after a restart.
 */
function limitNote(lanes, v) {
  const all = lanes.flatMap((l) => l.limits).map((x) => x[1]).filter((b) => b !== null);
  if (!all.length) return '';
  const on = /^1/.test(v.OMCI_GEM_US_RATE || '');
  return joined([v.VLAN_CFG_TYPE === undefined ? '' : trText('lanes.aChangeCountsFromThe')`${on ? trText('lanes.theStickAppliesTheUpload')`The stick applies the upload limit too: OMCI_GEM_US_RATE is on`
    : trText('lanes.theStickDoesNotApply')`The stick does not apply the upload limit, only the OLT can: OMCI_GEM_US_RATE is off`} (a change counts from the next restart).`,
  lanes.some((l) => l.kbit) ? trText('lanes.someOltsWriteKbitS')`Some OLTs write kbit/s where bytes/s are expected: if your plan is faster than the small number, the large one is probably meant${on ? trText('lanes.andOmciGemUsRate')`, and OMCI_GEM_US_RATE slows your upload: turn it off.` : '.'}` : ''].filter(Boolean), ' ');
}

/*
 * The words of a lane: { title, does: [[what, which way]], router, notes }.
 * `router` is the sentence that says what to set on the router.
 */
function laneWords(l, all, values = {}) {
  const others = all.some((o) => o !== l && o.kind !== 'unread');
  const notes = [];
  const w = { title: '', does: [], router: '', notes };

  if (l.kind === 'unread') {
    w.title = trText('lanes.aRuleThisPageCannot')`A rule this page cannot read`;
    w.router = l.rows[0].state === 'pending'
      ? trText('lanes.omcidCouldNotRemoveThis')`omcid could not remove this rule, so it may still be installed, and it no longer says what it does.`
      : trText('lanes.omcidDoesNotSayWhat')`omcid does not say what this rule does to the tags. This is the rule as it prints it.`;
    return w;
  }
  if (l.state !== 'live') notes.push(trText('lanes.omcidDidNotSendThis')`omcid did not send this rule to the switch, so it does nothing now.`);

  if (l.kind === 'drop') {
    const v = vlan(l.hasUp ? l.wan[1] : l.pon[1]);
    w.title = trText('lanes.dropped')`${v}, dropped`;
    w.does = [[trText('lanes.dropsIt')`drops it`, l.hasUp ? trText('lanes.fromTheRouter')`from the router` : trText('lanes.fromTheFibre')`from the fibre`]];
    w.router = l.hasUp ? (l.split ? trText('lanes.theOltAsksTheStick')`The OLT asks the stick to drop some of what the router sends on ${v}.` : trText('lanes.doNotUseOnThe')`Do not use ${v} on the router: the OLT asks the stick to drop it.`)
      : trText('lanes.nothingToSetOnThe')`Nothing to set on the router: ${v} belongs to a service that is not for it, so the stick keeps it out.`;
    if (l.hasUp && !l.split) notes.push(trText('lanes.theRuleListDoesNot')`The rule list does not say whether this is for one priority only: see VLAN translation, under The setup with your provider, below.`);
    if (l.split) notes.push(trText('lanes.anotherLanePassesSomeFrames')`Another lane passes some frames of this VLAN. The rule list does not say which: see VLAN translation, under The setup with your provider, below.`);
    return w;
  }

  const as = l.kind !== 'tags' || same(l.wan, l.pon);
  if (as) {
    /* A rewrite to the same VLAN: only the priority can change. */
    const re = l.rows.some((r) => /rewrite/.test(r.outer_action + r.inner_action));
    w.does = [[re ? trText('lanes.keepsTheVlanMayChange')`keeps the VLAN, may change its priority` : trText('lanes.passesAsIs')`passes as is`, l.hasUp && l.hasDown ? trText('lanes.bothWays')`both ways` : l.hasUp ? trText('lanes.towardTheOperator')`toward the operator` : trText('lanes.towardTheRouter')`toward the router`]];
  } else {
    if (l.hasUp) w.does.push([change(l.wan, l.pon), trText('lanes.towardTheOperator')`toward the operator`]);
    if (l.hasDown) w.does.push([change(l.pon, l.wan), trText('lanes.towardTheRouter')`toward the router`]);
  }

  const inner = list(l.wan);
  if (l.mcast) {
    w.title = trText('lanes.multicast')`Multicast`;
    if (l.kind !== 'tags') w.router = trText('lanes.multicastReachesTheRouterWith')`Multicast reaches the router with the tags it has on the fibre. The rule names no VLAN, so this page cannot say which one the router should expect.`;
    else if (bare(l.wan)) w.router = trText('lanes.reachesTheRouterUntaggedReceive')`${bare(l.pon) ? trText('lanes.multicast')`Multicast` : zero(l.pon) ? trText('lanes.multicastWithATagOf')`Multicast with a tag of VLAN 0 (a priority and no VLAN)` : trText('lanes.multicastOn')`Multicast on ${words(l.pon)}`} reaches the router untagged: receive it on the WAN port with no VLAN.`;
    else if (zero(l.wan)) w.router = trText('lanes.thisMulticastReachesTheRouter')`This multicast reaches the router with a tag of VLAN 0, a priority and no VLAN: there is no VLAN to set for it, and a router that drops such frames does not get it.`;
    else w.router = trText('lanes.receiveMulticastOnOnThe')`Receive multicast on ${words(l.wan)} on the router${as ? trText('lanes.theStickLeavesTheTag')`: the stick leaves the tag on.` : trText('lanes.theStickChangesTheTag')`: the stick changes the tag on the way.`}`;
    if (l.kind === 'tags' && all.some((o) => !o.mcast && o.hasDown)) notes.push(trText('lanes.multicastOnTheVlanOf')`Multicast on the VLAN of another lane is handed over as that lane says.`);
  } else if (l.kind === 'every') {
    w.title = others ? trText('lanes.everythingElse')`Everything else` : trText('lanes.everythingOnAnyVlan')`Everything, on any VLAN`;
    w.router = others ? trText('lanes.framesNoOtherLaneNames')`Frames no other lane names pass with the tags they have. Set on the router the VLAN your provider expects.`
      : trText('lanes.setOnTheRouterThe')`Set on the router the VLAN your provider expects, or none if it expects none. The stick changes no tag, and its rules do not name the VLAN.`;
  } else if (l.kind === 'any') {
    w.title = others ? trText('lanes.anyOtherVlan')`Any other VLAN` : trText('lanes.anyVlanMore')`Any VLAN`;
    w.router = trText('lanes.setOnTheRouterTheVLAN')`Set on the router the VLAN your provider expects: tagged frames pass unchanged, and the rules do not name the VLAN.`;
    /* rule_gen 3 is one rule a priority, eight of them for all. */
    const up = l.rows.filter((r) => r.dir !== '2');
    if (up.length && up.length < 8 && up.every((r) => r.rule_gen === '3')) notes.push(trText('lanes.onlyFramesOfSomePriorities')`Only frames of some priorities (802.1p) take this lane, and the rule list does not name them: frames of another priority may not pass.`);
  } else {
    w.title = bare(l.pon) ? trText('lanes.untaggedOnTheFibre')`Untagged on the fibre` : trText('lanes.onTheFibre')`${words(l.pon)} on the fibre`;
    if (!l.hasUp) {
      w.router = trText('lanes.onlyWhatComesDownThe')`Only what comes down: the router gets it ${bare(l.wan) ? trText('delivery.untagged')`untagged` : zero(l.wan) ? trText('lanes.withATagOfVlan')`with a tag of VLAN 0` : trText('lanes.on')`on ${words(l.wan)}`}.`;
    } else {
      const start = !inner.length ? trText('lanes.setNoVlanOnThe')`Set no VLAN on the router: it sends this untagged`
        : zero(l.wan) ? trText('lanes.thereIsNoVlanTo')`There is no VLAN to set: this is for frames the router sends with a tag of VLAN 0`
        : l.wan[1] === '*' && l.pon[1] === '*' ? trText('lanes.setOnTheRouterTheVLANyour')`Set on the router ${l.wan[0] === null ? '' : trText('lanes.twoTagsQinqOutside')`two tags (QinQ), ${vlan(l.wan[0])} outside `}the VLAN your provider expects, which the rule does not name`
        : inner.includes('*') ? trText('lanes.theRouterMaySend')`The router may send ${words(l.wan)}`
          : inner.length === 1 ? trText('lanes.setOnTheRouter')`Set ${words(l.wan)} on the router`
            : trText('lanes.setTwoTagsOnThe')`Set two tags on the router (QinQ), ${words(l.wan)}`;
      const did = change(l.wan, l.pon);
      w.router = trText('lanes.theStick')`${start}; the stick ${as ? trText('lanes.passesItUnchanged')`passes it unchanged` : joined([did,
        (l.pon[0] !== null && inner.length && l.wan[0] === null && l.pon[1] === l.wan[1] ? trText('lanes.aroundIt')` around it` : '')])}.`;
    }
  }

  if (!l.mcast && (l.wan[1] === '0' || l.pon[1] === '0')) notes.push(trText('lanes.vlan0IsATag')`VLAN 0 is a tag that carries a priority and no VLAN.`);
  if (l.vid0) notes.push(trText('lanes.framesTaggedVlan0A')`Frames tagged VLAN 0 (a priority and no VLAN) go the same way.`);
  if (l.eapol) notes.push(trText('lanes.8021xSignInFrames')`802.1X sign-in frames keep no tag, because VLAN_EAPOL_UNTAGGED is on.`);
  if (l.outerOnly) notes.push(trText('lanes.comingDownTheStickCompares')`Coming down, the stick compares only the outer tag, ${vlan(l.pon[0])}: a frame with another VLAN inside it goes the same way.`);
  if (!l.mcast && l.hasUp && !l.hasDown) notes.push(trText('lanes.thisRuleWorksTowardThe')`This rule works toward the operator only. Replies on the same VLAN come back by another lane, or not at all.`);
  if (l.split) notes.push(trText('lanes.anotherLaneTakesSomeOf')`Another lane takes some of the same frames. The stick tells them apart by priority or frame type, which its rule list does not name: see VLAN translation, under The setup with your provider, below.`);
  if (l.up.size > 1) notes.push(l.byPri ? trText('lanes.thePriorityOfAFrame')`The priority of a frame picks its GEM port. Topology shows which.`
    : trText('lanes.theRuleListDoesNotsay')`The rule list does not say how a frame picks one of the GEM ports.`);
  if (l.noQueue.length) notes.push(trText('lanes.omcidNamesNoUploadQueue')`omcid names no upload queue (T-CONT) for GEM port ${l.noQueue.join(', ')}, so what the router sends may not leave the stick. The OLT assigns the queue.`);
  if (l.limits.length) w.limit = limitWords(l);
  if (l.kind === 'tags' && !l.mcast) w.source = tagSource(l, values);
  return w;
}

/* What the lanes together say about the frames no lane names; '' while a
   rule is not read, since that one could be for them. */
function restWords(lanes) {
  const up = lanes.filter((l) => l.hasUp && l.kind !== 'drop');
  if (!up.length || lanes.some((l) => l.kind === 'unread') || up.some((l) => l.kind === 'every')) return '';
  const noTag = up.some((l) => l.kind === 'tags' && bare(l.wan));
  const anyVid = up.some((l) => l.kind === 'any' || (l.kind === 'tags' && l.wan[0] === null && l.wan[1] === '*'));
  return joined([(noTag ? '' : trText('lanes.noRuleTakesUntaggedFrames')`No rule takes untagged frames, so the router has to tag what it sends. `),
    (anyVid ? '' : up.every((l) => l.kind === 'tags' && bare(l.wan))
      ? trText('lanes.leaveTheRouterWithoutA')`Leave the router without a VLAN: what it sends on a VLAN does not reach your provider.`
      : trText('lanes.anyOtherVlanSetOn')`Any other VLAN set on the router does not reach your provider.`)]);
}

/* --- the rates ---------------------------------------------------------------- */

/*
 * What each GEM port carries now, from two reads of the totals of the driver
 * (/api/flows). The subtraction is here and nothing older than the last read is
 * kept. There is a figure only when the whole read follows from the one before:
 *   - the uptime of the stick grew as much as the clock of this page, which a
 *     restart, a computer that slept or an answer that came late breaks;
 *   - the same flows are there and no total went back. A flow the OLT sets
 *     up again starts from 0, and when one does the others may have too, so
 *     one that went back or is new drops the figures of all;
 *   - the reads are 7 to 30 s apart. The driver counts once a second, which
 *     makes a short interval wrong by a lot, and a long one is not "now".
 */
const FLOW_MIN_S = 7;
const FLOW_MAX_S = 30;
const FLOW_CLOCK_S = 1.5;   /* the uptime is in whole seconds */
let FLOWS = null;           /* the last read: { at, up, n: Map flow -> total } */
let RATES = null;           /* Map 'ds 1805' -> bytes a second, null: none yet */
let SLOTS = [];             /* the figures on screen: { box, dir, gems } */

function readTotals(d, at) {
  if (!d || !Array.isArray(d.flows) || !/^\d+$/.test(d.uptime || '')) return null;
  const n = new Map();   /* 'ds 1805 2': the way, the GEM port, the flow */
  try {
    for (const [dir, idx, gem, total] of d.flows) n.set([dir, gem, idx].join(' '), BigInt(total));
  } catch (e) { return null; }
  return { at, up: Number(d.uptime), n };
}

/* One answer of /api/flows, or null for none, read at `at` ms. */
function takeFlows(d, at) {
  const now = readTotals(d, at);
  const was = FLOWS;
  if (!now) {
    FLOWS = RATES = null;
  } else {
    const dt = was ? (at - was.at) / 1000 : 0;
    const follows = !!was && Math.abs(now.up - was.up - dt) <= FLOW_CLOCK_S && now.n.size === was.n.size
      && [...now.n].every(([k, v]) => was.n.has(k) && v >= was.n.get(k));
    if (follows && dt < FLOW_MIN_S) return;
    RATES = new Map();
    for (const [k, v] of now.n) {
      const port = k.slice(0, k.lastIndexOf(' '));
      RATES.set(port, follows && dt <= FLOW_MAX_S ? (RATES.get(port) || 0) + Number(v - was.n.get(k)) / dt : null);
    }
    FLOWS = now;
  }
  paintRates();
}

/* Nobody looks: what is on screen would be old when somebody does again. */
function forgetRates() {
  if (RATES) for (const k of RATES.keys()) RATES.set(k, null);
  paintRates();
}

const ratesShown = () => SLOTS.length > 0 && SLOTS[0].box.offsetParent !== null;

function paintRates() {
  for (const { box, dir, gems } of SLOTS) {
    const r = gems.map((g) => (RATES ? RATES.get(dir + ' ' + g) : undefined));
    const text = r.includes(undefined) ? '\u2014' : r.includes(null) ? trText('flow.measuring')`measuring`
      : bitrate(r.reduce((a, b) => a + b, 0));
    if (box.textContent !== text) setText(box, text);
  }
}

/* The GEM ports a lane uses one way, [] when a rule does not name its own.
   A drop toward the operator is made before a frame gets to a GEM port. */
function gemsOf(l, dir) {
  const [skip, name] = dir === 'us' ? ['2', 'us_gem'] : ['1', 'ds_gem'];
  if (l.kind !== 'unread' && (l.state !== 'live' || (dir === 'us' && (l.kind === 'drop' || l.mcast)))) return [];
  const g = l.rows.filter((r) => r.dir !== skip).map((r) => r[name]);
  return g.every(isVid) ? [...new Set(g)] : [];
}

/* The line with the figures of a lane, null for a lane without one. The
   totals are per GEM port, so lanes on one port have one number. */
function rateLine(l, all) {
  if (!FLOWS || l.kind === 'drop' || l.kind === 'unread') return null;
  const p = el('p', 'lane-rate');
  const others = new Set();
  const shared = [];
  let ports = 0;
  let shown = 0;
  for (const [dir, name] of [['ds', trText('lanes.download')`Download`], ['us', trText('lanes.upload')`Upload`]]) {
    const gems = gemsOf(l, dir);
    if (!gems.length) continue;
    const span = el('span', '', phrase(() => name + ' '));
    const box = el('b', '');
    span.append(box);
    if (shown++) p.append(document.createTextNode(' '));
    p.append(span);
    SLOTS.push({ box, dir, gems });
    ports = Math.max(ports, gems.length);
    const o = all.filter((x) => x !== l && gemsOf(x, dir).some((g) => gems.includes(g)));
    if (o.length) shared.push(phrase(() => String(name).toLowerCase()));
    o.forEach((x) => others.add(x));
  }
  if (!shown) return null;
  if (shared.length)
    p.append(el('small', '', trText('lanes.forAllTrafficOnThe')`${shown === 1 ? trText('lanes.thisNumberIs')`This number is` : shared.length === 2 ? trText('lanes.theseNumbersAre')`These numbers are` : trText('lanes.theNumberIs')`The ${shared[0]} number is`} for all traffic on the GEM port${ending(ports > 1 ? 's' : '')}, shared with ${others.size === 1 ? trText('lanes.anotherLane')`another lane.` : trText('lanes.otherLanes')`${others.size} other lanes.`}`));
  return p;
}

/* --- drawing ---------------------------------------------------------------- */

/* The tags as frames in frames: the outer tag is the box around the inner
   one. `own` marks the tags that only this side has, which the stick puts on
   or takes off, `name` says a tag in words. Named for a screen reader as one
   thing. */
function tagBox(tags, other, none, name = vlan) {
  const t = list(tags);
  const box = el('span', 'lane-tags' + (t.length ? '' : ' bare'));
  box.setAttribute('role', 'img');
  setAttr(box, 'aria-label', t.length ? joined(t.map(name), trText('lanes.outside')` outside `) : none);
  if (!t.length) { setText(box, none); return box; }
  let at = box;
  tags.forEach((v, i) => {
    if (v === null) return;
    const c = el('span', 'tag' + (v !== other[i] ? ' own' : ''), name(v));
    at.append(c);
    at = c;
  });
  return box;
}

function gemText(l) {
  const s = (x) => [...x].join(', ');
  const p = (x) => trText('lanes.gemPort')`GEM port${ending(x.size > 1 ? 's ' : ' ')}${s(x)}`;
  if (!l.up.size && !l.down.size) return l.kind === 'drop' ? '' : trText('lanes.gemPortNotKnown')`GEM port not known`;
  if (!l.up.size || !l.down.size) return p(l.up.size ? l.up : l.down);
  if (s(l.up) === s(l.down)) return p(l.up);
  return trText('lanes.upDown')`${p(l.up)} up, ${s(l.down)} down`;
}

function cell(cls, head) {
  const c = el('div', 'lane-cell ' + cls);
  c.append(el('span', 'lane-cap', head));
  return c;
}

const HEADS = [trText('delivery.onTheFibre')`On the fibre`, trText('lanes.whatTheStickDoes')`What the stick does`, trText('delivery.atTheRouter')`At the router`];

function drawLane(l, all, values) {
  const w = laneWords(l, all, values);
  const li = el('li', 'lane' + (l.kind === 'drop' ? ' cut-' + (l.hasUp ? 'up' : 'down') : l.kind === 'unread' ? ' unread' : ''));
  /* What to set on the router first: the drawing is for the one who wants to check it. */
  li.append(el('h4', '', w.title), el('p', 'lane-say', w.router));
  if (l.kind === 'unread') {
    li.append(el('code', 'lane-raw', Object.entries(l.rows[0]).map(([k, v]) => k + '=' + v).join(' ')));
    return li;
  }
  const row = el('div', 'lane-path');
  const fibre = cell('lane-fibre', HEADS[0]);
  const stick = cell('lane-stick', HEADS[1]);
  const router = cell('lane-router', HEADS[2]);
  const none = l.kind === 'drop' ? trText('lanes.nothing')`nothing` : l.kind === 'every' ? trText('lanes.anyTagsOrNone')`any tags or none` : trText('delivery.untagged')`untagged`;
  fibre.append(tagBox(l.pon, l.wan, none));
  const gem = gemText(l);
  const does = el('span', 'lane-does');
  for (const [what, way] of w.does) {
    const line = el('span', '');
    line.append(el('b', '', what), document.createTextNode(' '), el('small', '', way));
    does.append(line);
  }
  stick.append(does);
  router.append(tagBox(l.wan, l.pon, none));
  row.append(fibre);
  if (gem) row.append(el('span', 'lane-gem', gem));
  row.append(stick, router);
  li.append(row, ...[rateLine(l, all)].filter(Boolean));
  const more = joined([w.source, ...w.notes].filter(Boolean), ' ');
  if (more) li.append(el('p', 'lane-more', more));
  if (w.limit) li.append(el('p', 'lane-more', w.limit));
  return li;
}

function drawLanes(lanes, values, whole = true) {
  const box = el('div', 'lanes');
  const head = el('div', 'lane-path lane-head');
  head.setAttribute('aria-hidden', 'true');   /* each cell says its own */
  for (const h of HEADS) head.append(el('span', '', h));
  const ul = el('ul', '');
  ul.setAttribute('role', 'list');
  SLOTS = [];
  for (const l of lanes) ul.append(drawLane(l, lanes, values));
  /* The lanes say different things to set, and only one is the internet. */
  if (lanes.filter((l) => l.hasUp && l.kind !== 'drop').length > 1)
    box.append(el('p', 'me-note', trText('lanes.eachLaneSpeaksForIts')`Each lane speaks for its own frames only, and the rules do not say which one carries the internet: follow the lane that takes the VLAN your provider gave you, or untagged frames if it gave none.`));
  box.append(head, ul);
  paintRates();
  if (SLOTS.length)
    box.append(el('p', 'me-note', trText('lanes.downloadAndUploadAreRoughly')`Download and upload are roughly what the GEM port of the lane carries now, an average over about ten seconds.`));
  const rest = whole ? restWords(lanes) : '';
  if (rest) box.append(el('p', 'me-note', rest));
  const limit = limitNote(lanes, values);
  if (limit) box.append(el('p', 'me-note', limit));
  /* The setting is read at boot, and the page has only the stored one. */
  if (lanes.some((l) => [l.wan, l.pon].some((t) => t && t[0])))
    box.append(el('p', 'me-note', values.SVLAN_TPID_8100 === '1'
      ? trText('lanes.anOuterTagHereHas')`An outer tag here has TPID 0x8100, because SVLAN_TPID_8100 is on. If it was turned on after the last restart of the stick, the tag still has 0x88a8.`
      : trText('lanes.anOuterTagHereIs')`An outer tag here is an S-tag, TPID 0x88a8 (802.1ad), not a second 0x8100 tag, unless the stick last started with SVLAN_TPID_8100 on.`));
  return box;
}

/*
 * The same in one line for the Status tab: what to set on the router, '' when
 * the rules do not settle it. omcid prints no name of a service, so with
 * several of them it names the VLANs and leaves the choice to the provider.
 * Said only of tags the rules name on both ways, with every rule read, in
 * force and not replaced soon. s is parseServices().
 */
function routerSay(s, values) {
  const y = (s && s.summary) || {};
  /* refused is `?` after omcid came back without building the rules again: it does not know. */
  if (y.rebuild_pending !== '0' || y.pending !== '0' || y.dry_run !== '0' || (y.refused || '0') !== '0') return '';
  const lanes = buildLanes(s.rows, { values });
  const up = lanes.filter((l) => l.hasUp && l.kind !== 'drop');
  const sure = (l) => l.kind === 'tags' && l.state === 'live' && l.hasDown && list(l.wan).every((v) => isVid(v) && v !== '0')
    /* A VLAN the stick also drops, or two ways to one VLAN of the fibre: only one of them gets its replies. */
    && !lanes.some((o) => o !== l && o.hasUp && (o.kind === 'drop' ? same(o.wan, l.wan) : same(o.pon, l.pon) && !same(o.wan, l.wan)));
  if (!up.length || lanes.some((l) => l.kind === 'unread') || !up.every(sure)) return '';
  const none = up.find((l) => bare(l.wan));
  const vlans = [...new Map(up.filter((l) => !bare(l.wan)).map((l) => [list(l.wan).join(), words(l.wan)])).values()];
  if (!vlans.length) return bare(none.pon) ? trText('lanes.setNoVlan')`set no VLAN.` : trText('lanes.setNoVlanTheStick')`set no VLAN, the stick adds the tag.`;
  if (vlans.length === 1 && !none) return trText('lanes.set')`set ${list(up[0].wan).length > 1 ? trText('lanes.twoVlanTagsQinq')`two VLAN tags (QinQ), ` : ''}${vlans[0]}.`;
  /* The provider names the VLAN on the fibre. Where the stick changes the tags
     the router needs another one, so those services are told one by one. */
  const as = (l) => same(l.wan, l.pon) && !bare(l.wan);
  const other = up.filter((l) => !as(l));
  if (other.some((l) => !list(l.pon).every((v) => isVid(v) && v !== '0'))) return '';
  const describe = () => {
    const each = [...new Set(other.map((l) => String(trText('lanes.ifYourProviderGaveYou')` If your provider gave you ${bare(l.pon) ? trText('lanes.noneSetNone')`none, set none.`
      : words(l.pon) + (bare(l.wan) ? trText('lanes.orNoneSetNoVlan')` or none, set no VLAN: the stick adds the tag.` : trText('lanes.setMore')`, set ${words(l.wan)}.`)}`)))];
    if (each.length > 3) return '';
    const kept = [...new Set(up.filter(as).map((l) => String(words(l.wan))))];
    const named = kept.length > 4 ? trText('lanes.vlans')`${kept.length} VLANs` : kept.join(', ').replace(/, ([^,]*)$/, trText('common.lastInList')` and $1`);
    return (kept.length ? trText('lanes.setTheVlanYourProvider')`set the VLAN your provider gave you for the internet. This line has services on ${named}.`
      : trText('lanes.itDependsOnTheVlan')`it depends on the VLAN your provider gave you for the internet.`) + each.join('');
  };
  return describe() ? phrase(describe) : '';
}

export { routerSay, buildLanes, laneWords, restWords, drawLanes, tagBox, takeFlows, forgetRates, ratesShown };
