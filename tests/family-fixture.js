import { chromium } from 'playwright-core';
import { serve } from './serve.js';
import { fakeKey, workspace, virtualPRF } from './local-helpers.js';
import assert from 'node:assert/strict';
const server = await serve(),
  channel = process.env.CHROME_CHANNEL || 'chrome',
  browser = await chromium.launch({ channel });
const problems = [],
  drive = new Map(),
  api = fakeKey();
async function device(prf = true) {
  const ctx = await browser.newContext({
    serviceWorkers: 'block',
    viewport: { width: 375, height: 812 },
  });
  const p = await ctx.newPage();
  p.setDefaultTimeout(9000);
  p.on('dialog', (d) => d.accept());
  p.on('pageerror', () => problems.push('pageerror'));
  p.on('console', (m) => {
    if (m.text().includes(api) || /EF1-[\w-]{43}/.test(m.text()))
      problems.push('logged secret');
  });
  await virtualPRF(p, prf);
  await p.exposeFunction('fileRemove', (n) => drive.delete(n));
  await p.exposeFunction('fileList', () => [...drive.keys()]);
  await p.exposeFunction('fileRead', (n) => drive.get(n));
  await p.exposeFunction('fileWrite', (n, data) => {
    drive.set(n, data);
  });
  await p.goto('http://localhost:' + server.address().port);
  await p.waitForSelector('#pairCreate');
  return p;
}
async function unlock(p) {
  await p.click('#localPasskey');
  await p.waitForFunction(() => $('storage').textContent.length > 0);
}
async function options(p) {
  await p.click('nav [data-view="options"]');
}
async function attach(p) {
  if (await p.isVisible('nav')) await options(p);
  await p.evaluate(() => {
    cloud.identity = { clearCache: async () => {} };
    cloud.account = { homeAccountId: 'test', username: 'test' };
    graphStore = () => ({
      list: fileList,
      removePair: fileRemove,
      read: async (n) => new Blob([Uint8Array.from(await fileRead(n))]),
      write: async (n, b) =>
        fileWrite(n, [...new Uint8Array(await b.arrayBuffer())]),
    });
  });
}
async function connect(p) {
  await p.click('#cloudUnlock');
  await p.waitForFunction(() => !$('cloudUnlock').disabled);
  return p.evaluate(
    () => !!cloud.session && $('cloudInfo').textContent.includes('已同步'),
  );
}
async function key(p, value = api) {
  await options(p);
  await p.fill('#workspaceURL', workspace);
  await p.fill('#deviceKey', value);
  await p.click('#saveDevice');
  await p.waitForFunction(() => !$('saveDevice').disabled);
  assert.ok(
    await p.evaluate(
      async (expected) => (await access.token()) === expected,
      value,
    ),
  );
}
async function blocked(p) {
  assert.ok(
    await p.evaluate(async () => {
      try {
        await access.token();
        return false;
      } catch {
        return true;
      }
    }),
  );
}

export {
  server,
  browser,
  channel,
  drive,
  problems,
  api,
  device,
  unlock,
  options,
  attach,
  connect,
  key,
  blocked,
};
