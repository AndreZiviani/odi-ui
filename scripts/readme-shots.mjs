/*
 * The screenshots of the README, all from scripts/preview.sh, so that they can
 * be taken again after a change of the page. Needs puppeteer-core and Chrome,
 * as scripts/shot.mjs does.
 *
 *   scripts/preview.sh
 *   docker exec odi-ui-preview sh -c 'echo admin:preview > /etc/config/confd.auth'
 *   node scripts/readme-shots.mjs [scale] [directory] [names, with commas]
 *
 * and again with "PREVIEW_TRIAL=1 scripts/preview.sh" for the two shots of a
 * trial boot: the script sees which one runs. The scale is 1, or 2 for a large
 * README image. What the preview has no stub for is answered here (ANSWERS).
 */
import puppeteer from 'puppeteer-core';

const scale = Number(process.argv[2] || 1);
const out = process.argv[3] || 'docs/screenshots';
const only = process.argv[4] ? process.argv[4].split(',') : null;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const json = (raw) => JSON.stringify({ ok: true, raw, truncated: false });
const rule = (id, dir, gem, how) => `service id=${id} state=live dir=${dir} kind=forward uni_mask=1 us_gem=${dir === 2 ? '?' : gem} ds_gem=${gem} tcont_me=${dir === 2 ? '?' : 32769} ${how}\n`;

/* A line with one internet service, which the stick tags, and multicast. */
const ANSWERS = {
  /* The VLAN filters: the one in use and the one the Config shot types. */
  'omci?cmd=me&me=84': json(['110', '120'].map((vid, i) => `=================================\nEntityID: 0x0${i + 4}\nFilterTbl[0]: PRI 0,CFI 0, VID ${vid}\nFwdOp:  0x10\nNumOfEntries: 1\n=================================\n`).join('')),
  'omci?cmd=services': json(rule(0, 3, 1027, 'outer_action=pass inner_action=push wan_outer=none wan_inner=none pon_outer=none pon_inner=110')
    + rule(1, 2, 1026, 'outer_action=pass inner_action=pass wan_outer=none wan_inner=1900 pon_outer=none pon_inner=1900')
    + 'summary live=2 pending=0 dry_run=0 rebuild_pending=0 refused=0\n'),
  'omci?cmd=state': json('onu state  : O5\nmib sync   : 26\nmib resets : olt 1  local 0  olt in last 600 s 0  loop no  (loops 0)\nunknowns   : me 0  msg 0  no instance 0\n'),
  'omci?cmd=vlan': json('vlan mode   1 (manual tagging on)\nvlan type   1\nvlan vid    110\nvlan pri    0\nmanual tag  applied: vid 110 pri 0\nhandling    stick tags: vid 110 added to untagged frames\n'),
};

const browser = await puppeteer.launch({
  executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: 'new',
  args: ['--no-sandbox', '--disable-gpu', '--hide-scrollbars'],
});

async function open(width, height, theme, hash) {
  const ctx = await browser.createBrowserContext();
  const p = await ctx.newPage();
  await p.setViewport({ width, height, deviceScaleFactor: width < 500 ? 1 : scale, isMobile: width < 500, hasTouch: width < 500 });
  await p.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: theme }]);
  await p.setRequestInterception(true);
  let n = 0;
  p.on('request', (r) => {
    const path = r.url().split('/api/')[1] || '';
    if (ANSWERS[path]) return r.respond({ contentType: 'application/json', body: ANSWERS[path] });
    if (path === 'light') {
      /* A bend straightened after a while: worse, gone, better. It ends at the
         level of the status stub, which the rest of the page shows. */
      const t = n++;
      const v = t < 30 ? -22.62 + Math.sin(t * 1.7) * 0.07 : t < 35 ? '-inf' : -18.42 + Math.sin(t * 1.3) * 0.02;
      return r.respond({ contentType: 'application/json', body: json(`Rx Power: ${v} dBm\n`) });
    }
    return r.continue();
  });
  p.on('pageerror', (e) => { console.log('pageerror', e.message); process.exitCode = 1; });
  await p.goto('http://127.0.0.1:18080/', { waitUntil: 'load' });
  const f = await p.$$('#signin input');
  if (f.length) {
    for (const x of f) await x.evaluate((e) => { if (e.type !== 'checkbox') e.value = e.type === 'password' ? 'preview' : 'admin'; });
    await f[1].focus();
    await Promise.all([p.waitForNavigation({ timeout: 40000 }), p.keyboard.press('Enter')]);
  }
  await wait(2500);
  await p.evaluate((h) => { for (const d of document.querySelectorAll('dialog[open]')) d.close(); location.hash = h; }, hash);
  await wait(3000);
  return p;
}

const shots = {
  /* The waits: several polls, so that the rates and the traffic check are there. */
  'ui-status': [1280, 930, 'dark', 'status', () => wait(50000)],
  'ui-status-light': [1280, 930, 'light', 'status', () => wait(50000)],
  'ui-light': [1280, 700, 'dark', 'status', async (p) => { await p.click('#lt-go'); await wait(78000); await p.evaluate(() => document.activeElement.blur()); }],
  'ui-config': [1280, 860, 'dark', 'config/vlan', async (p) => { await edit(p); }],
  'ui-config-mobile': [390, 844, 'dark', 'config/vlan', async (p) => { const f = await edit(p); await f.evaluate((e) => scrollTo(0, e.getBoundingClientRect().top + scrollY - 330)); }],
  'ui-mactable': [1280, 580, 'dark', 'status', async (p) => { await wait(20000); await p.click('#l2-load'); await wait(1500); await show(p, '#l2-load', 300); }],
  'ui-services': [1280, 760, 'dark', 'omci/services', () => wait(30000)],
  'ui-firmware': [1280, 860, 'dark', 'system/firmware', () => {}],
};
const trial = {
  'ui-trial': [1280, 640, 'dark', 'system/firmware', () => {}],
  'ui-committing': [1280, 760, 'dark', 'system/firmware', (p) => p.evaluate(() => { [...document.querySelectorAll('summary')].find((s) => s.textContent === 'What committing means').parentElement.open = true; })],
};
const show = (p, sel, above) => p.evaluate((s, a) => { scrollTo(0, document.querySelector(s).getBoundingClientRect().top + scrollY - a); }, sel, above);
/* One change, so that the save bar is there. */
async function edit(p) {
  const f = await p.evaluateHandle(() => [...document.querySelectorAll('#p-config input')].find((x) => x.value === '110' && x.offsetParent));
  await f.evaluate((e) => { e.focus(); e.select(); });
  await p.keyboard.type('120');
  await wait(400);
  await p.evaluate(() => document.activeElement.blur());
  return f;
}

const probe = await open(1280, 800, 'dark', 'status');
const inTrial = await probe.evaluate(async () => { const f = await (await fetch('/api/firmware')).json(); return JSON.stringify(f).includes('"sw_commit":"1"') || /Trial boot/.test(document.body.innerText); });
await probe.close();
const set = inTrial ? trial : shots;
for (const n of only || []) if (!set[n]) { console.log(n, 'is not a shot of this preview'); process.exitCode = 1; }
await Promise.all(Object.entries(set).filter(([n]) => !only || only.includes(n)).map(async ([name, [w, h, theme, hash, then]]) => {
  const p = await open(w, h, theme, hash);
  await then(p);
  await wait(300);
  await p.screenshot({ path: `${out}/${name}.png` });
  console.log(name);
}));
await browser.close();
