/*
 * Optional, against scripts/preview.sh only. See docs/LOCALIZATION.md.
 * Collect screenshots from fixtures. Only the login POST reaches the preview.
 */
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

const base = 'http://127.0.0.1:18080';
const browser = await chromium.launch({ channel: process.env.BROWSER_CHANNEL || 'chrome' });
const views = [
  'status', 'config/line', 'config/vlan', 'config/identity', 'config/network',
  'config/services', 'config/stock', 'omci/services', 'omci/topology',
  'omci/mib', 'omci/phone', 'system/firmware', 'system/access', 'system/backup', 'system/logs',
];

try {
  const errors = [];
  function watchErrors(page) {
    page.on('console', (m) => {
      if (m.type() === 'error' && !m.text().startsWith('Failed to load resource:')) errors.push(m.text());
    });
    page.on('pageerror', (e) => errors.push(e.stack));
  }
  // A transient failure at sign-in must not change the preference. A
  // fresh document retries exactly once. No authentication is needed.
  for (const failure of [404, 500, 503, 'offline', 'broken']) {
    const test = await browser.newPage();
    watchErrors(test);
    let attempts = 0;
    await test.route('**/*', (route) => {
      const url = new URL(route.request().url());
      if (url.origin !== base || route.request().method() !== 'GET') return route.abort();
      if (url.pathname !== '/lang-ru.json' || ++attempts !== 1) return route.continue();
      if (failure === 'offline') return route.abort();
      if (failure === 'broken') return route.fulfill({ contentType: 'application/json', body: '{' });
      return route.fulfill({ status: failure });
    });
    await test.goto(base + '/login');
    await test.waitForSelector('#language');
    await test.evaluate(() => localStorage.setItem('odi-language', 'ru'));
    await test.reload();
    await test.waitForFunction(() => document.querySelector('#language').value === 'ru');
    await test.waitForLoadState('networkidle');
    assert.equal(await test.innerText('h1'), 'Sign in');
    assert.equal(await test.getAttribute('html', 'lang'), 'en');
    assert.equal(await test.evaluate(() => localStorage.getItem('odi-language')), 'ru');
    assert.equal(attempts, 1);
    await test.reload();
    await test.waitForSelector('html[lang=ru]');
    assert.equal(await test.innerText('h1'), 'Войти');
    assert.equal(attempts, 2);
    await test.selectOption('#language', 'en');
    assert.equal(await test.evaluate(() => localStorage.getItem('odi-language')), null);
    await test.close();
  }
  console.log('404, 500, 503, network error and malformed JSON recover on the next visit');
  const page = await browser.newPage({ locale: 'ru-RU', viewport: { width: 1366, height: 900 } });
  page.setDefaultTimeout(15000);
  const writes = [], loads = [];
  watchErrors(page);
  await page.route('**/*', async (r) => {
    const req = r.request();
    const { origin, pathname } = new URL(req.url());
    if (origin !== base) return r.abort();
    // The O5 fixture normally records completion on the first status poll.
    // Model an already configured stick, so every switch POST is a failure.
    if (['/api/firmware', '/api/init'].includes(pathname) && req.method() === 'GET') {
      const response = await r.fetch();
      const data = await response.json();
      (data.firmware || data).switches['confd.setup'] = true;
      return r.fulfill({ response, json: data });
    }
    if (req.method() !== 'GET' && pathname !== '/api/login') {
      writes.push(pathname);
      return r.fulfill({ json: { ok: true } });
    }
    if (pathname.startsWith('/lang-')) loads.push(pathname);
    return r.continue();
  });
  await page.addInitScript(() => {
    const start = window.setInterval, stop = window.clearInterval;
    window.intervals = new Map();
    window.setInterval = (fn, ms, ...args) => {
      const id = start(fn, ms, ...args);
      window.intervals.set(id, ms);
      return id;
    };
    window.clearInterval = (id) => { window.intervals.delete(id); stop(id); };
  });

  const lang = (code) => page.waitForFunction((c) => document.documentElement.lang === c, code);
  const synced = async (code) => {
    const values = await page.locator('#language, .dialog-language').evaluateAll((els) => els.map((n) => n.value));
    assert.deepEqual([...new Set(values)], [code]);
  };
  const choose = async (code, where = '#language') => {
    await page.selectOption(where, code);
    await lang(code);
    await synced(code);
  };
  const go = async (view) => {
    await page.evaluate((v) => { location.hash = v; }, view);
    await page.waitForFunction((v) => location.hash === '#' + v, view);
    await page.waitForTimeout(300);
  };
  const shot = async (name, code, theme, width = 1366) => {
    await page.emulateMedia({ colorScheme: theme });
    await page.setViewportSize({ width, height: 900 });
    await page.evaluate(() => window.scrollTo(0, 0));
    const file = [name.replace('/', '-'), code, theme, width].join('-');
    await page.screenshot({ path: 'build/screenshots/' + file + '.png', animations: 'disabled' });
  };

  await page.goto(base);
  await page.waitForSelector('#language');
  assert.equal(await page.locator('html').getAttribute('lang'), 'en');
  assert.deepEqual(loads, []);
  const heading = page.locator('h1');
  assert.equal(await heading.innerText(), 'Sign in');
  assert.equal(await page.locator('#language').getAttribute('aria-label'), 'Language');
  for (const code of ['en', 'ru']) {
    await choose(code);
    for (const theme of ['light', 'dark']) await shot('login', code, theme);
  }
  assert.deepEqual(loads, ['/lang-ru.json']);
  assert.equal(await page.locator('#language').getAttribute('aria-label'), 'Язык');
  assert.equal(await heading.innerText(), 'Войти');
  await page.fill('#pass', 'preview');
  await page.click('#signin-go');
  await page.waitForSelector('#tab-status');
  await lang('ru');
  await page.waitForFunction(() => [...window.intervals.values()].includes(15000));
  assert.equal(await page.innerText('#tab-status'), 'Состояние');
  assert.equal(await page.evaluate(() => localStorage.getItem('odi-language')), 'ru');

  if (!await page.isVisible('#wizard')) await page.click('#setup-open');
  const dialog = page.locator('#wizard');
  const step = await page.innerText('#wizard-title');
  for (const code of ['en', 'ru']) {
    await choose(code, '#wizard .dialog-language');
    assert(await dialog.isVisible());
    assert.equal((await page.innerText('#wizard-title')) === step, code === 'ru');
    for (const theme of ['light', 'dark']) await shot('setup', code, theme);
  }
  assert.deepEqual(writes, []);
  // Fail a selection in the dialog. Both controls keep the preference
  // until the user explicitly selects Default.
  await choose('en', '#wizard .dialog-language');
  await page.route('**/lang-ru.json', (route) => route.fulfill({ json: [] }), { times: 1 });
  const failed = page.waitForResponse(base + '/lang-ru.json');
  await page.selectOption('#wizard .dialog-language', 'ru');
  await (await failed).finished();
  await page.waitForLoadState('networkidle');
  assert(await dialog.isVisible());
  await synced('ru');
  assert.equal(await page.getAttribute('html', 'lang'), 'en');
  assert.equal(await page.evaluate(() => localStorage.getItem('odi-language')), 'ru');
  await choose('en', '#wizard .dialog-language');
  assert.equal(await page.evaluate(() => localStorage.getItem('odi-language')), null);
  await page.click('#wizard-x');
  await dialog.waitFor({ state: 'hidden' });
  assert.deepEqual(writes, []);

  await go('config/line');
  await choose('en');
  assert.equal(await page.evaluate(() => localStorage.getItem('odi-language')), null);
  const sn = page.locator('#f-GPON_SN');
  await sn.fill('TEST12345678');
  await page.evaluate(() => {
    document.querySelector('#confirm').checked = true;
    const select = document.querySelector('#f-LAN_ENABLE_IP2');
    select.selectedIndex = select.options.length - 1;
    window.originalField = document.querySelector('#f-GPON_SN');
  });
  const state = () => page.evaluate(async () => {
    const { EDITS } = await import('/state.js');
    const { encode, withPairs } = await import('/save.js');
    return {
      hash: location.hash, sameField: window.originalField === document.querySelector('#f-GPON_SN'),
      value: window.originalField.value, checked: document.querySelector('#confirm').checked,
      active: [...document.querySelectorAll('[role=tab][aria-selected=true]')].map((n) => n.id),
      radio: document.querySelector('input[name=vlan-delivery]:checked')?.value,
      secondary: document.querySelector('#f-LAN_ENABLE_IP2').value,
      body: encode(withPairs([...EDITS])), timers: [...window.intervals],
    };
  });
  const before = await state();
  assert.match(before.body, /GPON_SN=TEST12345678/);
  const undo = page.locator('.s-undo:visible').first();
  const label = await undo.getAttribute('aria-label');
  await choose('ru');
  assert.notEqual(await undo.getAttribute('aria-label'), label);
  assert.deepEqual(await state(), before);
  await choose('en');
  assert.equal(await undo.getAttribute('aria-label'), label);
  assert.deepEqual(await state(), before);
  // Bind one VLAN reply for the whole switching sequence.
  const english = 'The outer VLAN is not added: the OLT set up no service on VLAN 20. Meanwhile: the stick adds VLAN 10 with priority 0.';
  const ru = 'Внешний VLAN не добавлен: OLT не настроил сервис на VLAN 20. При этом модуль добавляет VLAN 10 с приоритетом 0.';
  const probe = await page.evaluateHandle(async () => {
    const { inForce } = await import('/delivery.js');
    const { setText } = await import('/i18n.js');
    const el = document.createElement('p');
    el.hidden = true;
    document.body.append(el);
    setText(el, inForce({
      manual: 'applied: vid 10 pri 0', outer: 'not applied: no service of the line carries it', waits: [],
    }, { VLAN_CFG_TYPE: '1', VLAN_MANU_MODE: '1', VLAN_MANU_OUTER_VID: '20' }).text);
    return el;
  });
  const vlanText = () => probe.evaluate((el) => el.textContent);
  assert.equal(await vlanText(), english);

  // Delay one response until after the user has chosen English again.
  let unblock, started;
  const hold = new Promise((resolve) => { unblock = resolve; });
  const pending = new Promise((resolve) => { started = resolve; });
  await page.route('**/lang-ru.json', async (route) => {
    loads.push('/lang-ru.json');
    started();
    await hold;
    await route.continue();
  }, { times: 1 });
  await page.selectOption('#language', 'ru');
  await pending;
  await choose('en');
  const late = page.waitForResponse(base + '/lang-ru.json');
  unblock();
  await (await late).finished();
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
  assert.equal(await vlanText(), english);
  assert.equal(await page.evaluate(() => localStorage.getItem('odi-language')), null);

  await sn.focus();
  await sn.evaluate((field) => field.setSelectionRange(2, 6));
  const caret = () => sn.evaluate((field) => [document.activeElement === field, field.selectionStart, field.selectionEnd]);
  const count = loads.length;
  const session = await page.context().newCDPSession(page);
  const counters = async () => {
    await session.send('HeapProfiler.collectGarbage');
    return session.send('Memory.getDOMCounters');
  };
  const initial = await counters();
  for (let i = 0; i < 50; i++) {
    const code = i % 2 ? 'en' : 'ru';
    // Dispatch without moving focus out of the editor.
    await page.locator('#language').evaluate((select, value) => {
      select.value = value;
      select.dispatchEvent(new Event('change'));
    }, code);
    await lang(code);
    assert.equal(await vlanText(), code === 'ru' ? ru : english);
    assert.deepEqual(await caret(), [true, 2, 6]);
    assert.deepEqual(await state(), before);
    await synced(code);
  }
  assert.equal(loads.length - count, 25);
  const final = await counters();
  console.log('50 switches, DOM counters after GC', initial, final);
  assert(final.jsEventListeners < initial.jsEventListeners + 10);
  assert(final.nodes < initial.nodes + 100);
  await session.detach();
  await probe.evaluate((el) => el.remove());
  await probe.dispose();
  await undo.click();

  await go('config/vlan');
  const radio = page.locator('input[name=vlan-delivery]:checked');
  const original = await radio.inputValue();
  const other = page.locator('input[name=vlan-delivery]:enabled:not(:checked)').first();
  const choice = await other.inputValue();
  // A VLAN change replaces the fieldset. Check the newly rendered input.
  await page.click('#vlan-' + choice);
  assert.equal(await radio.inputValue(), choice);
  assert.notEqual(choice, original);
  for (const code of ['ru', 'en']) {
    await choose(code);
    assert.equal(await radio.inputValue(), choice);
    assert.equal(await page.innerText('.deliver legend'), code === 'ru' ? 'Что отправляет ваш роутер?' : 'What does your router send?');
  }
  await page.click('#vlan-' + original);
  assert.equal(await radio.inputValue(), original);
  await go('status');
  await choose('ru');
  const idleLoads = loads.length;
  await page.waitForResponse((res) => new URL(res.url()).pathname === '/api/status', { timeout: 22000 });
  await page.waitForFunction(() => document.querySelector('#lc-head').textContent.includes('Линия'));
  assert.equal(loads.length, idleLoads);
  const sample = () => page.waitForResponse(base + '/api/light');
  await Promise.all([sample(), page.click('#lt-go')]);
  await choose('en');
  assert.equal(await page.innerText('#lt-go'), 'Stop');
  await sample();
  await choose('ru');
  assert(await page.isVisible('#light'));
  assert.equal(await page.innerText('#lt-go'), 'Остановить');
  assert.match(await page.locator('#lt-plot').evaluate((n) => n.style.background), /linear-gradient/);
  await page.click('#lt-go');
  console.log('Login, wizard, edits, request encoding, timers and refreshed status ok');

  // The actual selected tab label, not just the script used by the page.
  const captions = [
    ['Status', 'Состояние'], ['Line', 'Линия'], ['VLAN', 'VLAN'], ['ONU identity', 'Идентификация ONU'],
    ['Network', 'Сеть'], ['Services', 'Сервисы'], ['Stock keys', 'Параметры штатной прошивки'],
    ['Services', 'Сервисы'], ['Topology', 'Топология'], ['MIB browser', 'Обозреватель MIB'],
    ['Phone', 'Телефония'], ['Firmware', 'Прошивка'], ['Access', 'Доступ'],
    ['Backup & reset', 'Резервное копирование и сброс'], ['Logs & tools', 'Журналы и инструменты'],
  ];
  const layout = () => page.evaluate(() => {
    const visible = (el) => el.getClientRects().length && el.clientWidth;
    const problems = [];
    for (const n of document.querySelectorAll('button, [role=tab], label, h1, h2, h3, summary, dialog[open]')) {
      // The solo field has a 1px label for screen readers under a visible heading.
      if (!visible(n) || n.matches('.settings.solo .s-name')) continue;
      const style = getComputedStyle(n);
      const clipped = (size, limit, overflow) => size > limit + 2 && /hidden|clip/.test(overflow);
      if (clipped(n.scrollWidth, n.clientWidth, style.overflowX) ||
          clipped(n.scrollHeight, n.clientHeight, style.overflowY)) problems.push(n.id || n.innerText.slice(0, 40));
    }
    for (const parent of document.querySelectorAll('[role=tablist], header, dialog[open]')) {
      const row = [...parent.querySelectorAll('button,select')].filter(visible);
      for (const [i, a] of row.entries()) for (const b of row.slice(i + 1)) {
        const x = a.getBoundingClientRect(), y = b.getBoundingClientRect();
        if (Math.min(x.right, y.right) > Math.max(x.left, y.left) + 1 &&
            Math.min(x.bottom, y.bottom) > Math.max(x.top, y.top) + 1) problems.push([a.id, b.id]);
      }
    }
    return problems;
  });
  for (const view of views) {
    await go(view);
    for (const code of ['en', 'ru']) {
      await choose(code);
      assert.equal(await page.innerText('#tab-status'), code === 'en' ? 'Status' : 'Состояние');
      const tab = view === 'status' ? '#tab-status' : '#st-' + view.replace('/', '-');
      assert.equal(await page.getAttribute(tab, 'aria-selected'), 'true');
      assert.equal(await page.innerText(tab), captions[views.indexOf(view)][Number(code === 'ru')]);
      if (code === 'ru') {
        const mixed = await page.evaluate(() => [...document.querySelectorAll('p, label, button, .hint, td, dd')]
          .map((n) => n.innerText || '').filter((s) => /[а-яА-Я]/.test(s) && /\b(the stick|the router|the OLT|not applied|set up|no service|on the fibre)\b/i.test(s)));
        assert.deepEqual(mixed, [], view);
      }
      if (code === 'en') {
        const lines = (await page.innerText('body')).split('\n').filter((s) => /[а-яА-Я]/.test(s) && s !== 'Русский');
        assert.deepEqual(lines, [], view + ' did not return to English: ' + lines.slice(0, 3));
      }
      for (const theme of ['light', 'dark']) {
        await page.emulateMedia({ colorScheme: theme });
        for (const width of [360, 390, 768, 1366, 1920]) {
          await page.setViewportSize({ width, height: 900 });
          const extra = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
          assert.equal(extra, 0, [view, code, theme, width, extra].join(' '));
          assert.deepEqual(await layout(), [], [view, code, theme, width].join(' '));
          if ((width === 1366 || width === 390) &&
              ['status', 'config/vlan', 'omci/services', 'system/firmware'].includes(view))
            await shot(view, code, theme, width);
        }
      }
    }
  }
  // Load the real app without a registry, even with a stored preference.
  await page.route('**/languages.json', (r) => r.fulfill({ status: 404 }));
  const requested = loads.length;
  await page.reload();
  await page.waitForSelector('#tab-status');
  await page.waitForFunction(() => [...window.intervals.values()].includes(15000));
  assert.equal(await page.innerText('#tab-status'), 'Status');
  assert.equal(await page.isVisible('#language'), false);
  assert.equal(loads.length, requested);
  assert.equal(await page.evaluate(() => localStorage.getItem('odi-language')), 'ru');
  assert.deepEqual(errors, []);
  assert.deepEqual(writes, []);
  console.log('15 views, 2 languages, 2 themes, 5 widths, no unexpected writes or page errors');
} finally {
  await browser.close();
}
