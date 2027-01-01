/*
 * The data the page renders from, and the three questions asked of it: where a
 * value came from, what applying it costs, and whether the firmware is
 * currently ignoring it.
 *
 * One module because every other one reads it and the bootstrap fills it once.
 * Held behind an object rather than exported as bare `let`s: the bootstrap
 * REPLACES these (SCHEMA is reassigned, not appended to), and a destructured
 * import would capture the old empty array.
 */

import { joined, phrase, trText, setAttr } from './i18n.js';
import { el, get, clearFail } from './dom.js';

const S = {
  SCHEMA: [], VALUES: {}, META: {}, CONS: {}, DEFAULTS: {}, BASELINE: {},
  /* mask name -> [{ bit, feature, module }], from /api/features. */
  FEATURES: {},
  /* name -> { apply, action, pair, reader, note, unset, rare, empty }, from /api/settings: what
     THIS image does with the key. Empty on an image without the table, and
     then every key is offered as before. */
  SETTINGS: {},
  /* /api/firmware, for the switch files and the lan-ip override. */
  FW: {},
  /* Set once a reboot is asked for: the page follows it, and polls nothing else. */
  REBOOTING: false,
  /* Set while the diagnostics bundle is being built (tools.js): confd answers
     nothing else meanwhile, so the polls pause and a failed one is no outage. */
  BUNDLING: false,
  /* What was picked on Config > VLAN, see vlanPicked(). */
  VLAN_PICK: null,
};

/*
 * The four apply classes, as the page labels them. The names are the ones
 * docs/SETTINGS.md in odi-oss uses (LIVE, SERVICE RESTART, ...), in sentence
 * case, so the doc and the page say the same words.
 *
 * They are ordered by what they cost, and the page draws that order: one to
 * four bars on every badge, in the save bar and in the confirmations alike,
 * so the price of a change reads the same wherever it is shown.
 */
const CLASS_LABEL = {
  live: trText('state.live')`Live`,
  restart: trText('state.serviceRestart')`Service restart`,
  internet: trText('state.interruptsInternet')`Interrupts internet`,
  reboot: trText('firmware.reboot')`Reboot`,
};
const CLASS_RANK = { live: 1, restart: 2, internet: 3, reboot: 4 };
/* What each one means, in the words the legend and the tooltips use. */
const CLASS_MEANS = {
  live: trText('state.atOnce')`at once`,
  restart: trText('state.internetStaysUp')`internet stays up`,
  internet: trText('state.dropsWhileTheLineReconnects')`drops while the line reconnects`,
  reboot: trText('state.fromTheNextStart')`from the next start`,
};
/* The ones that ask before they act. */
const CLASS_CONFIRMS = new Set(['reboot', 'internet']);

/* The badge, one markup for every place a cost is shown. */
function costBadge(cls, text) {
  const b = el('span', 'cost cost-' + cls);
  /* The words in their own span, so a row can show the bars alone. */
  b.append(el('i', 'bars'), el('span', 'cost-text', text || CLASS_LABEL[cls] || cls));
  if (CLASS_MEANS[cls]) setAttr(b, 'title', phrase(() => CLASS_LABEL[cls] + ': ' + CLASS_MEANS[cls]));
  return b;
}

/* Whether this image says which keys it reads. */
function imageAware() {
  return Object.keys(S.SETTINGS).length > 0;
}

/* The settings row for a key, or null: a key this image does not read. */
function settingOf(name) {
  return S.SETTINGS[name] || null;
}

/* The ONU identity keys, which omcid reports only while its switch is on. */
const IDENTITY_SWITCH = 'omci-identity.on';
function identitySwitchOn() {
  return Boolean((S.FW.switches || {})[IDENTITY_SWITCH]);
}

/* Whether the stick reports the stored identity: undefined while the page does
   not know it, or on an image without the switch. */
function identityReported() {
  return S.FW.switches && imageAware() ? identitySwitchOn() : undefined;
}

/* Whether omcid reports a key now: the identity ones only with the switch on. */
function reportedNow(name) {
  const set = settingOf(name);
  return !(set && /omci-identity\.on/.test(set.reader)) || identitySwitchOn();
}

/* Pending edits, keyed by name. Kept out of the DOM so switching tabs or
   re-filtering cannot silently drop a change the user has typed -- and read
   back by renderValue, so a re-render shows the edit rather than the stored
   value. */
const EDITS = new Map();

/*
 * Where a value came from.
 *
 * The image ships only ten defaults in /etc/config_default*.xml; the rest are
 * built into the MIB with no read-only way to read them out. So a key is judged
 * against the image default where one exists, and otherwise against a baseline
 * captured from a stick considered correct. Anything with neither reference is
 * left unlabelled rather than guessed at.
 */
function provenance(row, raw) {
  const name = row.name;
  if (name in S.DEFAULTS) {
    return raw === S.DEFAULTS[name]
      ? { cls: 'default', label: 'image default' }
      : { cls: 'changed', label: 'changed', was: S.DEFAULTS[name], from: 'image default' };
  }
  if (name in S.BASELINE) {
    return raw === S.BASELINE[name]
      ? null
      : { cls: 'changed', label: 'changed', was: S.BASELINE[name], from: 'baseline' };
  }
  return null;
}

/* The apply class, preferring the derived one over the schema's. */
function applyOf(row) {
  return (S.CONS[row.name] || {}).apply || row.apply || 'unknown';
}

/*
 * Whether a key's `depends` condition holds. The firmware ignores some keys
 * unless others are set a particular way — VLAN_MANU_TAG_VID is applied only
 * when VLAN_CFG_TYPE=1 and VLAN_MANU_MODE=1, by omcid here as by omci_app on
 * the stock firmware. Saying so is more useful than showing a value that
 * looks live and is not.
 *
 * Judged on the values a Save would leave, pending edits included, so
 * choosing VLAN config mode 1 unlocks the VLAN ID before anything is saved.
 */
function dependsUnmet(row) {
  const m = S.META[row.name];
  if (!m || !m.depends) return null;
  /* The priority goes in the outer tag too, whichever side adds the inner one. */
  if (row.name === 'VLAN_MANU_TAG_PRI' && twoTags(vlanPicked())) return null;
  const unmet = m.depends.split('&').filter((c) => {
    const [k, v] = c.split('=');
    const now = EDITS.has(k) ? EDITS.get(k) : S.VALUES[k];
    return now !== v && !(/^\d+$/.test(now || '') && Number(now) === Number(v));
  });
  return unmet.length ? unmet : null;
}

/* Whether another key's `depends` names this one. */
function gatesOthers(name) {
  return Object.values(S.META).some((m) => m.depends
    && m.depends.split('&').some((c) => c.split('=')[0] === name));
}

/*
 * Drop the pending edits of keys the firmware would ignore. A key turns
 * ignored when the one gating it is changed back (VLAN ID typed, then config
 * mode set to 0), and an edit to it would be saved for nothing.
 */
function dropIgnoredEdits() {
  for (const k of [...EDITS.keys()]) {
    const row = S.SCHEMA.find((r) => r.name === k);
    if (row && dependsUnmet(row)) EDITS.delete(k);
  }
}


/*
 * The VLAN handling of the line as one choice, from the stored keys (odi-oss
 * docs/SETTINGS.md, VLAN handling): the rules of the OLT with any type but 1,
 * else the router tags and the stick passes it on (router), the stick adds the
 * VLAN (stick), or it adds the outer VLAN around the tag of the router (outer)
 * or both (both). An outer VLAN is read with type 1 only.
 */
const VLAN_SET = ['VLAN_CFG_TYPE', 'VLAN_MANU_MODE', 'VLAN_MANU_TAG_VID', 'VLAN_MANU_TAG_PRI', 'VLAN_MANU_OUTER_VID', 'SVLAN_TPID_8100'];
/* A number as omcid reads the store: the leading digits, so 01 is 1; -1 without any. */
const cfgNum = (v) => { const m = /^\d+/.exec(v || ''); return m ? Number(m[0]) : -1; };
function vlanChoice(v) {
  if (cfgNum(v.VLAN_CFG_TYPE) !== 1) return 'olt';
  const tags = cfgNum(v.VLAN_MANU_MODE) === 1;
  return v.VLAN_MANU_OUTER_VID ? (tags ? 'both' : 'outer') : (tags ? 'stick' : 'router');
}
const twoTags = (id) => id === 'outer' || id === 'both';
/* The values a Save would leave. */
const vlanNow = () => ({ ...S.VALUES, ...Object.fromEntries(EDITS) });
/* The choice on the page: the one taken on Config > VLAN (delivery.js) while
   its edits wait, as a number still to be typed does not show in the values. */
const vlanPicked = () => S.VLAN_PICK || vlanChoice(vlanNow());
/* Whether this firmware has the key of the outer VLAN. */
const outerKnown = () => !!(S.FW.outer_vid || S.VALUES.VLAN_MANU_OUTER_VID);

/*
 * The VLAN the stick tags upstream with, or null when it adds no tag: omcid
 * builds the manual tag only with VLAN_CFG_TYPE=1, VLAN_MANU_MODE=1 and both a
 * VLAN ID and a priority, as omci_app does on the stock firmware.
 */
function vlanTag(v) {
  const set = (k) => v[k] !== undefined && v[k] !== '';
  return cfgNum(v.VLAN_CFG_TYPE) === 1 && cfgNum(v.VLAN_MANU_MODE) === 1
    && set('VLAN_MANU_TAG_VID') && set('VLAN_MANU_TAG_PRI') ? v.VLAN_MANU_TAG_VID : null;
}

/* Whether a change goes from the VLAN rules of the OLT to one that has to be
   compared with them: router tags, where only those rules are lost, or two
   tags, where they name the VLANs to type. */
function leavesOltRules(before, after) {
  return vlanChoice(before) === 'olt' && vlanChoice(after) !== 'olt' && (vlanTag(after) === null || twoTags(vlanChoice(after)));
}

/*
 * What the router must tag once the rules of the OLT are gone: read from the
 * upstream rules omcid has live (parseServices), each a pair of tags on the
 * router side and on the fibre side, or must no longer tag, where they take a
 * tag off. Null when they change no tag. A lone tag is the inner one. With
 * `two` the stick adds what they put on the fibre, so it is only to compare.
 */
function oltRulesRisk(services, two = false) {
  const lead = two ? trText('state.theVlanRulesOfThe')`The VLAN rules of the OLT stop. ` : trText('state.theVlanRulesOfTheOLT')`The VLAN rules of the OLT stop: the stick changes no tag any more. `;
  const ask = trText('state.theRouterMayNowNeed')`the router may now need the VLAN used on the fibre`;
  const up = ((services || {}).rows || []).filter((r) => r.state === 'live' && r.kind === 'forward' && (r.dir === '1' || r.dir === '3'));
  if (!up.length) return two ? lead : trText('state.ifTheyAddedOrChanged')`${lead}If they added or changed the VLAN, ${ask}, and the service stops until it tags it.`;
  /* An outer tag that the row does not know on either side, and does not
     change, takes nothing from what the inner one says. */
  const same = (r) => r.wan_outer === '?' && r.pon_outer === '?' && (r.outer_action === 'pass' || r.outer_action === '?')
    && r.wan_inner !== r.pon_inner;
  const side = (r, s) => [same(r) ? 'none' : r[s + '_outer'], r[s + '_inner']].filter((v) => v !== 'none');
  const vlans = new Set();
  const off = new Set();
  let unread = false;
  for (const r of up) {
    const wan = side(r, 'wan');
    const pon = side(r, 'pon');
    if (r.wan_inner === r.pon_inner && r.pon_inner !== '?' && r.outer_action === 'pass' && r.inner_action === 'pass') continue;
    const read = (tags) => tags.every((v) => /^\d+$/.test(v));
    if (!pon.length && wan.length) {
      off.add(String(read(wan) ? trText('lanes.vlan')`VLAN ${wan.join(trText('state.outsideVlan')` outside VLAN `)}` : trText('state.aVlanTag')`a VLAN tag`));
    } else if (read(pon)) {
      if (pon.length && pon.join() !== wan.join()) vlans.add(pon.join(trText('state.outsideVlan')` outside VLAN `));
    } else if (pon.join() !== wan.join() || pon.includes('?')) unread = true;
  }
  if (two) return lead + (vlans.size ? trText('state.theyPutVlanOnThe')`They put VLAN ${[...vlans].join(trText('state.orVlan')` or VLAN `)} on the fibre: compare it with the VLANs here. ` : '');
  if (!vlans.size && !off.size) {
    return unread ? trText('state.ifTheyAddedOrChanged')`${lead}If they added or changed the VLAN, ${ask}, and the service stops until it tags it.` : null;
  }
  const said = [];
  if (vlans.size) {
    said.push(trText('state.theyPutVlanOnThefibre')`They put VLAN ${[...vlans].join(trText('state.orVlan')` or VLAN `)} on the fibre, so ${ask}: tag it on the WAN of the router, or the service stops, even with the ONU in O5.`);
  }
  if (off.size) {
    said.push(trText('state.theyTakeOffTheFrames')`They take ${[...off].join(trText('state.or')` or `)} off the frames of the router, and that tag would now go out on the fibre: if the router tags it, stop tagging there, or the service may stop, even with the ONU in O5.`);
  }
  return lead + said.join(' ');
}

/*
 * What a VLAN change can do to the service, or null when it cannot cut it.
 * These keys are LIVE: saving applies them at once, normally with the ONU
 * in O5, so a tag the OLT does not accept stops the traffic with every light
 * still green. `before` is what the stick holds, `after` the same with the edits,
 * `services` the rules omcid installed, when they could be read.
 */
function vlanRisk(before, after, services) {
  const describe = () => [serviceRisk(before, after, services), mgmtRisk(before, after)].filter(Boolean).join(' ');
  return describe() ? phrase(describe) : null;
}

/* The management VLAN of the stick goes off while a rule of the line names its
   VLAN, so a page opened over it is lost with the save. */
function mgmtRisk(before, after) {
  const m = Number(after.MGMT_VLAN);
  const adds = (v) => {
    const id = vlanChoice(v);
    return [id === 'stick' || id === 'both' ? v.VLAN_MANU_TAG_VID : '', twoTags(id) ? v.VLAN_MANU_OUTER_VID : ''].some((x) => Number(x) === m);
  };
  return m >= 2 && adds(after) && !adds(before)
    ? trText('state.vlanIsAlsoTheManagement')`VLAN ${m} is also the management VLAN of the stick, which goes off while the line uses it: the stick answers on its untagged address only.` : null;
}

function serviceRisk(before, after, services) {
  const from = vlanChoice(before);
  const to = vlanChoice(after);
  if (twoTags(to)) return outerRisk(before, after, services);
  const rest = tagRisk(before, after, services);
  if (!twoTags(from)) {
    const [was, now] = [before, after].map((v) => v.SVLAN_TPID_8100 === '1');
    if (was === now) return rest;
    return (rest ? rest + ' ' : '') + (now
      ? trText('state.svlanTpid8100GoesOn')`SVLAN_TPID_8100 goes on: after the next restart the stick drops everything that comes down with one VLAN tag. Only a line whose OLT sends rules with two tags needs it.`
      : trText('state.svlanTpid8100GoesOff')`SVLAN_TPID_8100 goes off: restart the stick right after the save. Until then, if it has started with it, it drops what comes down with one VLAN tag.`);
  }
  /* The key goes at once, the TPID of the switch only with a restart. */
  return trText('state.theStickStopsAddingThe')`The stick stops adding the outer VLAN ${before.VLAN_MANU_OUTER_VID} at once. Restart it right after the save: until then, if it has started for two tags, it drops what comes down with one.${rest ? ' ' + rest : ''}`;
}

/* The same for a change to two tags, or of one with them. */
function outerRisk(before, after, services) {
  const id = vlanChoice(after);
  const o = after.VLAN_MANU_OUTER_VID;
  const i = after.VLAN_MANU_TAG_VID;
  const same = (k) => Number(before[k] || 0) === Number(after[k] || 0);
  const wait = before.SVLAN_TPID_8100 !== '1' && after.SVLAN_TPID_8100 === '1';
  if (id === vlanChoice(before) && !wait) {
    if (same('VLAN_MANU_OUTER_VID') && (id === 'outer' || same('VLAN_MANU_TAG_VID'))) return null;
    return trText('state.theStickAddsVlanFrom')`The stick adds VLAN ${o}${id === 'both' ? trText('state.aroundVlan')` around VLAN ${i}` : trText('state.aroundTheTagOfThe')` around the tag of the router`} from now on. If the OLT does not carry it the service stops at once, even with the ONU in O5.`;
  }
  return trText('state.theStickAddsVlanWhile')`${leavesOltRules(before, after) ? oltRulesRisk(services, true) : ''}The stick adds VLAN ${o} ${id === 'both' ? trText('state.aroundVlanTheRouterHas')`around VLAN ${i}: the router has to send untagged frames, so remove the VLAN from its WAN. `
      : trText('state.aroundTheVlanTheRouter')`around the VLAN the router sends: the router has to tag the inner one. `}${wait ? trText('state.thisNeedsARestartOf')`This needs a restart of the stick. Until then ${id === 'both' ? trText('state.itAddsVlanAlone')`it adds VLAN ${i} alone` : trText('state.whatTheRouterSendsPasses')`what the router sends passes as is`}, and the service may be down. ` : ''}While it runs, every other service of the line stops, TV and phone too, IGMP snooping does not run, and the stick is reached on its untagged address only.`;
}

/* The same for the choices with one tag or none, the outer VLAN left out. */
function tagRisk(before, after, services) {
  const was = vlanTag(before);
  const now = vlanTag(after);
  if (vlanChoice(before) !== 'olt' && vlanChoice(after) === 'olt') {
    return trText('state.theVlanRulesOfTheOLTapply')`${was === null ? '' : trText('state.theStickStopsTaggingVlan')`The stick stops tagging VLAN ${was}. `}The VLAN rules of the OLT apply again: frames of the router that no rule names may be dropped, so the router may have to tag another VLAN, or none. If the rules do not fit what the router sends, the service stops, even with the ONU in O5.`;
  }
  if (was === now) return leavesOltRules(before, after) ? oltRulesRisk(services) : null;
  if (now === null) {
    return trText('state.theStickStopsTaggingVlanupstream')`The stick stops tagging VLAN ${was}: upstream frames reach the OLT as the router sends them. On a line whose OLT accepts only tagged frames the service stops at once, even with the ONU in O5, unless the router tags VLAN ${was} itself.`;
  }
  if (was === null) {
    return trText('state.theStickStartsTaggingUntagged')`The stick starts tagging untagged frames with VLAN ${now}. If the OLT does not carry that VLAN the service stops at once, even with the ONU in O5. Frames the router tags itself no longer pass: remove the VLAN from its WAN.`;
  }
  return trText('state.theStickTagsWithVlan')`The stick tags with VLAN ${now} instead of ${was}. If the OLT does not carry VLAN ${now} the service stops at once, even with the ONU in O5.`;
}

/*
 * The same for a live apply that takes along what was stored before: from what
 * the change goes the page cannot see, so this says only what the stored keys do.
 * `sure` when the stick said that one waits (waitingRisk() in delivery.js).
 */
function waitingVlanRisk(stored, sure = false) {
  const tag = vlanTag(stored);
  const id = vlanChoice(stored);
  const outer = stored.VLAN_MANU_OUTER_VID;
  return joined([sure ? trText('state.aVlanChangeSavedEarlier')`A VLAN change saved earlier is not applied yet, and this save applies it at once: `
    : trText('state.ifAVlanChangeWaits')`If a VLAN change waits too, it is applied at once: `, twoTags(id)
    ? trText('state.theStickThenAddsVlan')`the stick then adds VLAN ${outer} around ${id === 'both' ? trText('lanes.vlan')`VLAN ${stored.VLAN_MANU_TAG_VID}` : trText('state.theTagOfTheRouter')`the tag of the router`}, if it has started with SVLAN_TPID_8100. If the OLT does not carry VLAN ${outer} the service stops, even with the ONU in O5.`
    : tag !== null
    ? trText('state.theStickThenTagsWith')`the stick then tags with VLAN ${tag}. If the OLT does not carry VLAN ${tag} the service stops, even with the ONU in O5.`
    : id !== 'olt'
      ? trText('state.theStickThenChangesNo')`the stick then changes no tag. If the line needs a VLAN the service stops until the router tags it, even with the ONU in O5.`
      : trText('state.theVlanRulesOfTheOLTthen')`the VLAN rules of the OLT then apply. If they do not fit what the router sends the service stops, even with the ONU in O5.`]);
}

/*
 * Decode an OMCI_CUSTOM_* value against the plugins the image actually ships.
 *
 * These four masks are the least documented settings on the device -- the stick
 * arrives with OMCI_CUSTOM_RDP=4 and upstream has an open issue from 2022
 * asking what that means. It is not a mystery: each bit loads one plugin from
 * lib/features, the plugin's filename IS the bit, and the function it defines
 * is the feature. schema/features.tsv is generated from the image's own ELF
 * symbol tables, so this decode is read off the firmware rather than asserted.
 *
 * The value is DECIMAL. `flash set` accepts nothing else, which is worth
 * knowing before you type 0x102 and watch it store 0.
 *
 * Bits with no plugin are reported rather than dropped: a bit set here that
 * this image cannot load does nothing, and that is the useful thing to see.
 */
function decodeMask(name, value) {
  const rows = S.FEATURES[name];
  if (!rows || !rows.length) return null;

  const raw = String(value ?? '').trim();
  if (!raw) return null;
  const n = /^0[xX]/.test(raw) ? Number(raw) : Number(raw);
  if (!Number.isInteger(n) || n < 0) return null;

  const known = [];
  const unknown = [];
  let covered = 0;

  for (let b = 0; b < 31; b++) {
    const bit = 1 << b;
    if (!(n & bit)) continue;
    const hit = rows.filter((r) => Number(r.bit) === bit);
    if (hit.length) {
      known.push({ bit, names: hit.map((r) => r.feature) });
      covered |= bit;
    } else {
      unknown.push(bit);
    }
  }
  return { n, known, unknown, covered };
}

/*
 * Whether the page is only the password form: the built-in admin / admin is
 * in force (no confd.auth, or a safe-mode boot) and nobody has saved a
 * password since confd started. confd says both in /api/firmware; a safe-mode
 * boot keeps defaultauth until the reboot, so authsaved is what opens it.
 */
function pwGate(fw = S.FW) {
  return !!(fw && fw.defaultauth && !fw.authsaved);
}

/* The stored values from the stick, and with them the end of the red box that
   says they could not be read. */
async function readValues(opts) {
  S.VALUES = await get('/api/values', opts);
  clearFail('values');
}

export {
  S, EDITS, readValues, pwGate, provenance, applyOf, dependsUnmet, gatesOthers, dropIgnoredEdits, decodeMask, vlanTag, vlanRisk, waitingVlanRisk, leavesOltRules,
  VLAN_SET, vlanChoice, vlanPicked, vlanNow, twoTags, outerKnown, cfgNum,
  CLASS_LABEL, CLASS_RANK, CLASS_MEANS, CLASS_CONFIRMS, costBadge, imageAware, settingOf, IDENTITY_SWITCH, identitySwitchOn, identityReported, reportedNow,
};
