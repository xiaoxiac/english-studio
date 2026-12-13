// Optional local-only check with the user's own file. No private fields are printed.
import { serve } from './serve.js';
import { setupLocal, unlockLocal, virtualPRF } from './local-helpers.js';
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
const source = await readFile(new URL('../private/seed.json', import.meta.url));
const expected = JSON.parse(source.toString('utf8'));
const server = await serve(0, true);
const browser = await chromium.launch({
  channel: process.env.CHROME_CHANNEL || 'chrome',
});
try {
  const origin = 'http://localhost:' + server.address().port;
  for (const local of [true, false]) {
    const ctx = await browser.newContext({ serviceWorkers: 'block' });
    const page = await ctx.newPage();
    page.setDefaultTimeout(10000);
    page.on('dialog', (d) => d.accept());
    await virtualPRF(page);
    let seedReads = 0;
    const base = local ? origin : 'https://study.xiaoxiac.top';
    await ctx.route('**/*', async (route) => {
      const url = new URL(route.request().url());
      if (url.origin !== base) return route.abort();
      if (url.pathname === '/private/seed.json') {
        seedReads++;
        if (!local) return route.abort();
      }
      if (local) return route.continue();
      // Simulate the production origin using only local, public files.
      const response = await fetch(origin + url.pathname, {
        redirect: 'error',
      });
      await route.fulfill({
        status: response.status,
        contentType: response.headers.get('content-type') || 'text/plain',
        body: Buffer.from(await response.arrayBuffer()),
      });
    });
    await page.goto(base + '/');
    await setupLocal(page);
    await page.click('nav [data-view="options"]');
    if (!local) {
      assert.equal(seedReads, 0);
      assert(
        await page.evaluate(async () => !(await get('profile', 'student'))),
      );
      await page.setInputFiles('#backupFile', {
        name: 'seed.json',
        mimeType: 'application/json',
        buffer: source,
      });
      await page.waitForSelector('#merge');
      assert(!(await page.isVisible('#replace')));
      await page.click('#merge');
      await unlockLocal(page);
    }
    const verify = () =>
      page.evaluate(async (data) => {
        for (const [name, list] of Object.entries(data)) {
          const rows = await allRecords(name);
          if (
            rows.length !== list.length ||
            list.some(
              (r) =>
                !rows.some(
                  (v) =>
                    v.id === r.id && JSON.stringify(v) === JSON.stringify(r),
                ),
            )
          )
            return false;
          if (await rawRead(name, 'count')) return false;
        }
        return (await get('meta', 'seed'))?.version === 1;
      }, expected.data);
    assert(await verify(), 'imported records do not match the original');
    if (local) {
      await page.evaluate(async () => {
        const profile = await get('profile', 'student');
        await put('profile', { ...profile, grade: 'edited' });
        await removeRecord(
          'learningEvents',
          (await allRecords('learningEvents'))[0].id,
        );
      });
      await page.click('#localSeed');
      await page.click('#merge');
      await unlockLocal(page);
      assert(
        await page.evaluate(
          async (n) =>
            (await get('profile', 'student')).grade === 'edited' &&
            (await allRecords('learningEvents')).length === n,
          expected.data.learningEvents.length,
        ),
      );
    }
    assert.equal(seedReads, local ? 2 : 0);
    console.log(
      'PASS',
      local
        ? 'local initialization and non-destructive reimport'
        : 'production origin simulation, manual import and zero seed requests',
      Object.values(expected.data).map((a) => a.length),
    );
    await ctx.close();
  }
} finally {
  await browser.close();
  server.close();
}
