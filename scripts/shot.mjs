/*
 * Open the page in a real browser, screenshot every tab, and fail on any
 * console error or failed request.
 *
 * web-check.mjs proves the module graph loads and the functions run; it cannot
 * see that a grid rule put every label in the wrong row, or that a hardcoded
 * '+' rendered a negative bound as "+-4 dBm". Both of those shipped and were
 * found here, by looking.
 *
 * Needs scripts/preview.sh running, and puppeteer-core driving the browser you
 * already have. It signs in on the sign-in page; a fresh preview answers only
 * to admin / admin and is locked to the password step, so it saves the
 * password SHOT_PASSWORD there first. SHOT_PORT for a preview on another port.
 *
 *   npm i puppeteer-core && node scripts/shot.mjs
 *
 * Deliberately NOT part of `make check`: it wants a browser and a network
 * install, and the checks that gate a build must not.
 */
import puppeteer from 'puppeteer-core';

const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
/* The preview on this machine only: this saves a password. */
const BASE = 'http://127.0.0.1:' + (process.env.SHOT_PORT || '18080');
const PASSWORD = process.env.SHOT_PASSWORD || 'preview-preview';

const browser = await puppeteer.launch({
  executablePath: CHROME, headless: 'new',
  args: ['--no-sandbox', '--disable-gpu', '--hide-scrollbars'],
});
const page = await browser.newPage();
await page.setViewport({ width: 1400, height: 1000, deviceScaleFactor: 2 });

/* True when the page accepted the password and left /login. */
async function signIn(password) {
  await page.goto(BASE + '/login', { waitUntil: 'networkidle0', timeout: 30000 });
  await page.$eval('#user', (e) => { e.value = 'admin'; });
  await page.type('#pass', password);
  await page.click('#signin-go');
  await page.waitForFunction(() => location.pathname !== '/login'
    || document.querySelector('#signin-msg').className === 'bad', { timeout: 30000 });
  if (new URL(page.url()).pathname === '/login') return false;
  await page.waitForNetworkIdle({ timeout: 30000 });
  return true;
}
if (!await signIn(PASSWORD)) {
  if (!await signIn('admin')) throw new Error('neither SHOT_PASSWORD nor admin signs in');
  await page.waitForSelector('#pw-pass', { visible: true, timeout: 30000 });
  await page.type('#pw-pass', PASSWORD);
  await page.type('#pw-pass2', PASSWORD);
  await page.click('#pw-save');
  await page.waitForFunction(() => !document.body.classList.contains('pwgate'), { timeout: 30000 });
}

/* From here on, not before: a wrong password above is a 401. */
const problems = [];
page.on('console', (m) => { if (m.type() === 'error') problems.push('console: ' + m.text()); });
page.on('pageerror', (e) => problems.push('pageerror: ' + e.message));
page.on('requestfailed', (r) => problems.push('failed: ' + r.url() + ' ' + r.failure()?.errorText));
page.on('response', (r) => { if (r.status() >= 400) problems.push(`HTTP ${r.status()} ${r.url()}`); });

await page.goto(BASE + '/', { waitUntil: 'networkidle0', timeout: 30000 });
await new Promise((r) => setTimeout(r, 1500));

/* Every view, by the hash that names it. */
const views = ['status', 'config/line', 'config/vlan', 'config/identity', 'config/network',
               'config/services', 'config/stock', 'omci/services', 'omci/topology', 'omci/mib',
               'system/firmware', 'system/access', 'system/backup', 'system/logs'];
for (const v of views) {
  await page.evaluate((h) => { location.hash = h; }, v);
  /* The OMCI views fork omcicli once per card, so they need longer than a
     view that only re-renders what is already loaded. */
  await new Promise((r) => setTimeout(r, /firmware|omci/.test(v) ? 1800 : 500));
  const sw = await page.evaluate(() => document.documentElement.scrollWidth);
  if (sw > 1400) problems.push(`${v}: horizontal overflow, ${sw}px`);
  await page.screenshot({ path: `/tmp/ui-${v.replace('/', '-')}.png`, fullPage: true });
}

/* The tablist must answer the arrow keys, not only the mouse. */
await page.evaluate(() => { location.hash = 'status'; });
await page.focus('#tab-status');
await page.keyboard.press('ArrowRight');
await new Promise((r) => setTimeout(r, 300));
const afterArrow = await page.evaluate(() => location.hash);
if (afterArrow !== '#config') problems.push('ArrowRight on Status went to ' + afterArrow);

const counts = await page.evaluate(() => ({
  settings: document.querySelectorAll('#p-config .setting').length,
  stockRows: document.querySelectorAll('#sections .setting').length,
  meters: document.querySelectorAll('.meter').length,
  ladder: document.querySelectorAll('#ladder li').length,
  flowSides: document.querySelectorAll('#flow .side').length,
  saveBarVisible: !document.querySelector('#savebar').hidden,
  meCards: document.querySelectorAll('#services-cards .me-card').length,
  meUnread: document.querySelectorAll('#services-cards .me-card.unread').length,
  meTableOptions: document.querySelectorAll('#me-select option').length,
  meInstances: document.querySelectorAll('#me-out .me-inst').length,
  slots: document.querySelectorAll('#parts .slot').length,
  title: document.title,
}));

console.log(JSON.stringify(counts, null, 2));
console.log(problems.length ? '\nPROBLEMS:\n' + problems.join('\n') : '\nno console errors, no failed requests');
await browser.close();
