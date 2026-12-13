import { chromium } from 'playwright-core';
import { serve } from './serve.js';
import {
  setupLocal,
  unlockLocal,
  setKey,
  fakeKey,
  workspace,
  virtualPRF,
} from './local-helpers.js';
import assert from 'node:assert/strict';

const site = await serve();
const channel = process.env.CHROME_CHANNEL || 'chrome';
const browser = await chromium.launch({ channel });
const errors = [];
const key = fakeKey(),
  replacement =
    fakeKey().slice(0, 7) + '.~+/' + fakeKey().slice(3).repeat(6) + '==';
let calls = 0;
async function device(hasPrf) {
  const context = await browser.newContext({
    viewport: { width: 375, height: 812 },
    serviceWorkers: 'block',
  });
  const page = await context.newPage();
  page.setDefaultTimeout(12000);
  page.on('pageerror', () => errors.push('page error'));
  page.on('console', (msg) => {
    if ([key, replacement].some((value) => msg.text().includes(value)))
      errors.push('key logged');
  });
  page.on('dialog', (dialog) => dialog.accept());
  const remove = await virtualPRF(page, hasPrf);
  await page.route(workspace + '/**', async (route) => {
    calls++;
    if (route.request().headers().authorization !== 'Bearer ' + replacement)
      errors.push('unexpected key');
    await route.fulfill({ json: {} });
  });
  await page.goto('http://localhost:' + site.address().port);
  await page.waitForSelector('#pairCreate');
  return { page, remove };
}
try {
  const { page, remove } = await device(true);
  await page.evaluate(() => {
    window.goodPRF = localPRF;
    let count = 0;
    localPRF = async (...args) =>
      ++count === 2 ? openDataKey(randomBytes(32)) : goodPRF(...args);
  });
  await page.click('#pairCreate');
  await page.waitForFunction(() => !$('pairCreate').disabled);
  assert(await page.evaluate(async () => !(await protectionHeader())));
  await page.evaluate(() => {
    localPRF = goodPRF;
  });
  await setupLocal(page);
  await page.click('nav [data-view="options"]');
  assert.match(
    await page.textContent('#prfStatus'),
    /Encryption round-trip passed · 是/,
  );
  assert.equal(
    await page.evaluate(() => document.documentElement.scrollWidth),
    375,
  );
  await setKey(page, key);
  await page.fill(
    '#workspaceURL',
    'https://ws-mock.cn-beijing.maas.aliyuncs.com.invalid',
  );
  await page.fill('#deviceKey', replacement);
  await page.click('#saveDevice');
  assert.ok(
    await page.evaluate(async (k) => (await access.token()) === k, key),
  );
  await page.fill('#workspaceURL', workspace);
  await page.fill('#deviceKey', '\u200b' + replacement + '\u200b');
  await page.click('#saveDevice');
  await page.waitForFunction(() => !$('saveDevice').disabled);
  assert.ok(
    await page.evaluate(async (v) => (await access.token()) === v, replacement),
    'Pasted Bearer token must round-trip without boundary formatting',
  );
  for (const [invalid, expected] of [
    ['', /请先粘贴/],
    ['sk-' + '****', /脱敏/],
    ['sk-' + 'short', /不完整/],
    ['sk-' + 'sp-' + key.slice(3), /套餐/],
    ['st-' + key.slice(3), /临时/],
    ['ws-' + key.slice(3), /开头/],
    [key + ' extra', /空格/],
    [key + ':extra', /字符/],
    [key.repeat(90), /过长/],
    [key + '\u200bextra', /不可见/],
    ['Bearer ' + key, /Bearer/],
  ]) {
    await page.fill('#deviceKey', invalid);
    await page.click('#saveDevice');
    await page.waitForFunction(() => !$('saveDevice').disabled);
    assert.ok(
      await page.evaluate(
        async ({ v, original }) =>
          !$('deviceKey').value &&
          (await access.token()) === v &&
          !$('toast').textContent.includes(original) &&
          safeMessage('Bearer ' + v) === '[已隐藏]' &&
          safeMessage(v) === '[已隐藏]',
        { v: replacement, original: key },
      ),
    );
    assert.ok(expected.test(await page.textContent('#toast')));
  }
  assert.equal(calls, 0);
  console.log(
    'PASS extended Bearer format, safe paste, local errors and preservation of previous encrypted key',
  );
  await page.evaluate(async () => {
    await put('profile', { id: 'student', grade: 'sample-grade' });
    await cache('example', {
      name: 'saved',
      favorite: true,
      blob: new Blob(['cached']),
    });
  });
  assert.ok(
    await page.evaluate(
      async (secrets) => {
        async function clean(v) {
          if (v instanceof Blob) return clean(await v.text());
          if (v instanceof CryptoKey) return false;
          if (v && typeof v === 'object') {
            for (const val of Object.values(v))
              if (!(await clean(val))) return false;
          }
          return typeof v !== 'string' || secrets.every((k) => !v.includes(k));
        }
        for (const name of (await database).objectStoreNames) {
          if (
            !(await clean(await rawRead(name, 'getAll'))) ||
            !(await clean(await rawRead(name, 'getAllKeys')))
          )
            return false;
        }
        const h = await protectionHeader();
        const injected = {
          apiKey: 'forbidden',
          credential: 'forbidden',
          prfOutput: 'forbidden',
          shortcut: {},
          protectedKey: 'forbidden',
        };
        if (encodeRecord(injected) !== '{}') return false;
        await put('meta', { id: 'legacy', ...injected });
        const backup = await sealBackup(
          await makeBackup(true),
          localKeys.backup,
        );
        const pack = await readBackup(
          await unlockBackup(backup, localKeys.backup),
        );
        const exported = JSON.stringify(pack);
        return (
          !exported.includes('forbidden') &&
          !exported.includes(h.shortcut.credential) &&
          !exported.includes(h.shortcut.wrap) &&
          (await clean([localStorage, sessionStorage, pack]))
        );
      },
      [key, replacement],
    ),
  );
  const sibling = await page.context().newPage();
  await sibling.goto(page.url());
  await sibling.evaluate(() => lockChannel.postMessage('lock'));
  await page.waitForSelector('#localPasskey');
  await sibling.close();
  await page.waitForSelector('#localPasskey');
  const blocked = () =>
    page.evaluate(async () => {
      try {
        await request(endpoint(true), '{}', new AbortController().signal);
        return false;
      } catch {
        return true;
      }
    });
  assert.ok(await blocked());
  await page.click('#localPasskey');
  await page.waitForFunction(() => state.profile?.grade === 'sample-grade');
  await page.evaluate(async () => {
    await request(endpoint(true), '{}', new AbortController().signal);
  });
  assert.equal(calls, 1);
  await page.click('nav [data-view="options"]');
  await page.click('#localActive summary');
  await page.fill('#idleMinutes', '2');
  await page.fill('#maxMinutes', '5');
  await page.click('#saveLimits');
  await page.waitForFunction(() => localHeader.maximum === 5);
  await page.evaluate(() => {
    lastUsed -= 121000;
  });
  assert.ok(await blocked());
  await page.evaluate(() => scheduleLock());
  await page.waitForSelector('#localPasskey');
  await unlockLocal(page);
  await page.evaluate(() => {
    sessionStart -= 301000;
  });
  assert.ok(await blocked());
  await page.evaluate(() => scheduleLock());
  await unlockLocal(page);
  await page.click('nav [data-view="options"]');
  await page.click('#clearDevice');
  await page.waitForFunction(() =>
    $('deviceStatus').textContent.includes('尚未'),
  );
  assert.ok(await blocked());
  assert.equal(
    await page.evaluate(async () => await (await cache('example')).blob.text()),
    'cached',
  );
  assert.equal(calls, 1);
  await page.click('#lockNow');
  await page.waitForSelector('#localPasskey');
  await remove();
  await page.click('#localPasskey');
  await page.waitForFunction(() => $('lockError').textContent.includes('失败'));
  assert(await blocked());
  const fallback = (await device(false)).page;
  await fallback.click('#pairCreate');
  await fallback.waitForFunction(() => !$('pairCreate').disabled);
  assert(await fallback.evaluate(async () => !(await protectionHeader())));
  assert.deepEqual(errors, []);
  console.log(
    'PASS',
    channel,
    'PRF round-trip, no fallback, key isolation, lock, storage, backup, cache, rotation and revoked credential',
  );
} finally {
  await browser.close();
  site.close();
}
