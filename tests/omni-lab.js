import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { serve } from './serve.js';
import {
  virtualPRF,
  setupLocal,
  setKey,
  fakeKey,
  workspace,
} from './local-helpers.js';

const server = await serve();
const browser = await chromium.launch({
  channel: process.env.CHROME_CHANNEL || 'chrome',
});
const key = fakeKey();
try {
  const page = await browser.newPage({
    viewport: { width: 375, height: 812 },
    serviceWorkers: 'block',
  });
  const errors = [];
  let consent = true;
  page.on('pageerror', (e) => errors.push(e.name));
  page.on('dialog', (d) => (consent ? d.accept() : d.dismiss()));
  await page.route('https://**', (r) => r.abort());
  await virtualPRF(page);
  await page.goto('http://localhost:' + server.address().port);
  await setupLocal(page);
  await setKey(page, key);
  const run = async (id) => {
    await page.click('#' + id);
    await page.waitForFunction(() => !$('labProbe').disabled);
    return page.textContent('#labStatus');
  };
  await page.evaluate(
    ({ key, workspace }) => {
      const orig = window.fetch;
      const test = (window.fixture = {
        chat: 0,
        uploads: [],
        deletes: 0,
        probe: 0,
        errors: [],
        state: 'ok',
      });
      const expect = (ok, msg) => {
        if (!ok) {
          test.errors.push(msg);
          throw Error(msg);
        }
      };
      let sample, name;
      const url =
        'https://my.microsoftpersonalcontent.com/sample?secret=never-display';
      const root =
        workspace + '/api/v1/uploads?action=getPolicy&model=qwen3.5-omni-plus';
      cloud.account = { homeAccountId: 'test' };
      cloud.identity = {
        acquireTokenSilent: async () => ({ accessToken: 'test-ms' }),
      };
      window.fetch = async (raw, init = {}) => {
        const href = String(raw);
        const auth = init.headers?.Authorization;
        if (href.startsWith('omni-')) {
          expect(!auth, 'authenticated asset');
          if (test.state === 'tamper') return new Response('corrupt');
          return orig(raw, init);
        }
        if (href === root) {
          if (auth === 'Bearer invalid-cors-test-key') {
            test.probe++;
            return new Response('', { status: 401 });
          }
          expect(
            auth === 'Bearer ' + key && init.redirect === 'error',
            'unexpected policy headers',
          );
          return Response.json({
            data: {
              upload_host:
                test.state === 'unsafe'
                  ? 'https://bad.example'
                  : 'https://mock.oss-cn-beijing.aliyuncs.com',
              upload_dir: 'dashscope-instant/abc/123',
              x_oss_object_acl: 'private',
              x_oss_forbid_overwrite: 'true',
              oss_access_key_id: 'id',
              signature: 'private-signature',
              policy: 'temporary-policy',
            },
          });
        }
        if (href === 'https://mock.oss-cn-beijing.aliyuncs.com') {
          const body = init.body;
          expect(
            !auth &&
              body.get('x-oss-object-acl') === 'private' &&
              body.get('Signature') === 'private-signature',
            'unsafe OSS',
          );
          const file = body.get('file');
          const expected =
            file.size === 256640
              ? 'dad7c35b522b675e0cd6373cca3a426d6885114b0093ed71d399d1dbc4d4d6bb'
              : 'e952cad56a1e5d85cb0354d217cdf3286854f1261b349ebf3434b3a38463ccd2';
          expect(
            (await digest(await file.arrayBuffer())) === expected,
            'wrong sample',
          );
          test.uploads.push(file.size);
          if (test.state === 'stall')
            return new Promise((_, reject) =>
              init.signal.addEventListener('abort', () =>
                reject(init.signal.reason),
              ),
            );
          return new Response('');
        }
        if (href === workspace + '/compatible-mode/v1/chat/completions') {
          test.chat++;
          const payload = JSON.parse(init.body);
          const input = payload.messages[0].content[0].input_audio;
          expect(
            auth === 'Bearer ' + key && init.redirect === 'error',
            'unsafe model authorization',
          );
          expect(
            input.format === 'm4a' &&
              init.body.length < 1500 &&
              payload.max_tokens === 128 &&
              !init.body.includes('orange rabbit'),
            'model payload',
          );
          if (input.data === url)
            expect(
              !init.headers['X-DashScope-OssResourceResolve'],
              'unwanted resolution',
            );
          else
            expect(
              input.data.startsWith('oss://dashscope-instant/') &&
                init.headers['X-DashScope-OssResourceResolve'] === 'enable',
              'invalid OSS link',
            );
          if (test.state === 'fail')
            return new Response('private-signature', { status: 502 });
          return Response.json({
            id: url,
            usage: { prompt_tokens: 39, completion_tokens: 10, extra: url },
            choices: [
              {
                message: {
                  content:
                    test.state === 'mismatch'
                      ? 'silver dolphin'
                      : 'Orange rabbit. Purple window. Silver dolphin.',
                },
              },
            ],
          });
        }
        if (href.startsWith('https://graph.microsoft.com/')) {
          expect(auth === 'Bearer test-ms', 'missing Graph token');
          if (href.endsWith('/approot')) return Response.json({ id: 'root' });
          if (init.method === 'PUT') {
            name = href.split('/').at(-2).slice(0, -1);
            expect(/^studio-probe-[\da-f-]{36}\.m4a$/.test(name), 'file name');
            sample = init.body;
            return Response.json({
              name,
              id: 'new-test-id',
              size: sample.size,
            });
          }
          if (init.method === 'DELETE') {
            expect(href.endsWith('/items/new-test-id'), 'wrong deletion');
            test.deletes++;
            return new Response(null, { status: 204 });
          }
          return Response.json({ '@microsoft.graph.downloadUrl': url });
        }
        if (href === url) {
          expect(!auth && init.credentials === 'omit', 'token leak');
          if (test.state === 'cancelDrive')
            return new Promise((_, reject) => {
              test.downloading = true;
              init.signal.addEventListener('abort', () =>
                reject(init.signal.reason),
              );
            });
          return new Response(sample);
        }
        expect(false, 'unexpected fetch');
      };
    },
    { key, workspace },
  );
  const mode = (state) =>
    page.evaluate((s) => {
      fixture.state = s;
    }, state);
  assert.match(await run('labProbe'), /401/);
  consent = false;
  assert.match(await run('labInfer'), /取消/);
  consent = true;
  await mode('tamper');
  assert.match(await run('labUpload'), /未通过/);
  await mode('unsafe');
  assert.match(await run('labUpload'), /未通过/);
  await mode('ok');
  assert.match(await run('labUpload'), /未调用模型/);
  assert.equal(await page.evaluate(() => fixture.chat), 0);
  assert.match(await run('labInfer'), /21 秒识别通过/);
  await page.selectOption('#labClip', 'long');
  assert.match(await run('labInfer'), /25 分钟识别通过/);
  assert.equal(
    await page.evaluate(() => document.documentElement.scrollWidth),
    375,
  );
  if (process.env.LAB_PREVIEW)
    await page
      .locator('#omniLab')
      .screenshot({ path: 'build/omni-preview.png' });
  await page.selectOption('#labClip', 'short');
  await mode('stall');
  await page.click('#labInfer');
  await page.waitForFunction(() => fixture.uploads.length === 4);
  await page.click('#labCancel');
  await page.waitForFunction(() => !$('labProbe').disabled);
  assert.equal(await page.evaluate(() => fixture.chat), 2);
  await page.selectOption('#labPath', 'drive');
  await mode('cancelDrive');
  await page.click('#labInfer');
  await page.waitForFunction(() => fixture.downloading);
  await page.click('#labCancel');
  await page.waitForFunction(() => !$('labProbe').disabled);
  await mode('fail');
  assert.match(await run('labInfer'), /未通过/);
  assert.match(await page.textContent('#labResult'), /502/);
  await mode('mismatch');
  assert.match(await run('labInfer'), /未通过三组/);
  await mode('ok');
  assert.match(await run('labInfer'), /识别通过/);
  const result = await page.evaluate(async () => ({
    test: fixture,
    rows: await allRecords('usage'),
    log: $('labResult').textContent,
  }));
  assert.deepEqual(result.test.errors, []);
  assert.deepEqual(result.test.uploads, [256640, 256640, 18270941, 256640]);
  assert.equal(result.test.deletes, 4);
  assert.equal(result.test.chat, 5);
  assert.equal(result.test.probe, 1);
  assert.equal(result.rows.length, 5);
  assert.doesNotMatch(
    JSON.stringify(result),
    /private-signature|never-display|temporary-policy|studio-probe-|oss:\/\//,
  );
  assert(!JSON.stringify(result).includes(key));
  await page.evaluate(() => {
    lastUsed = 0;
    sessionStart = 0;
  });
  await page.evaluate(() => $('labInfer').click());
  await page.waitForFunction(() => !$('labInfer').disabled);
  assert.equal(await page.evaluate(() => fixture.chat), 5);
  assert.deepEqual(errors, []);
  console.log(
    'PASS mobile upload lab: probe, binary integrity, cancellation, OSS and Graph isolation, marker checks, cleanup and usage',
  );
} finally {
  await browser.close();
  server.close();
}
