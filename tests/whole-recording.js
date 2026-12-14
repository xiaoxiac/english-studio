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
try {
  const page = await browser.newPage({
    viewport: { width: 375, height: 812 },
    serviceWorkers: 'block',
  });
  const errors = [];
  let allow = true;
  page.on('pageerror', (e) => errors.push(e.name));
  page.on('dialog', (d) => (allow ? d.accept() : d.dismiss()));
  await page.route('https://**', (r) => r.abort());
  await virtualPRF(page);
  await page.goto('http://localhost:' + server.address().port);
  await setupLocal(page);
  const key = fakeKey();
  await setKey(page, key);
  await page.click('nav [data-view="classroom"]');
  assert.equal(await page.inputValue('#audioOptions-mode'), 'whole');
  assert.equal(
    await page.inputValue('#audioOptions-model'),
    'qwen3.5-omni-plus',
  );
  assert.equal(await page.isVisible('#audioOptions-short'), false);
  await page.evaluate(
    ({ key, workspace }) => {
      const orig = window.fetch;
      const t = (window.fixture = {
        key,
        policy: 0,
        models: [],
        uploads: 0,
        chats: 0,
        synth: 0,
        errors: [],
      });
      const expect = (ok, msg) => {
        if (!ok) t.errors.push(msg);
      };
      const host = 'https://mock.oss-cn-beijing.aliyuncs.com';
      window.fetch = async (url, init = {}) => {
        if (!String(url).startsWith('https:')) return orig(url, init);
        expect(
          init.redirect === 'error' &&
            init.credentials === 'omit' &&
            init.cache === 'no-store',
          'unsafe request',
        );
        if (url === host) {
          t.uploads++;
          const file = init.body.get('file');
          expect(
            !init.headers?.Authorization &&
              init.body.get('x-oss-object-acl') === 'private' &&
              init.body.get('Signature') === 'test-signature',
            'unsafe upload',
          );
          expect(
            !file.name.includes('private') &&
              (await digest(await file.arrayBuffer())) === t.hash,
            'changed upload',
          );
          t.uri = 'oss://' + init.body.get('key');
          if (t.mode === 'cancel')
            return new Promise((_, reject) =>
              init.signal.addEventListener('abort', () =>
                reject(init.signal.reason),
              ),
            );
          if (t.mode === 'offline') throw TypeError('Load failed');
          return new Response('', { status: 200 });
        }
        expect(init.headers.Authorization === 'Bearer ' + t.key, 'invalid key');
        if (
          url.startsWith(workspace + '/api/v1/uploads?action=getPolicy&model=')
        ) {
          t.policy++;
          t.models.push(new URL(url).searchParams.get('model'));
          return Response.json({
            data: {
              upload_host:
                t.mode === 'unsafe' ? 'https://other.example.com' : host,
              upload_dir: 'dashscope-instant/u/test',
              x_oss_object_acl: 'private',
              x_oss_forbid_overwrite: 'true',
              oss_access_key_id: 'test',
              signature: 'test-signature',
              policy: 'test-policy',
            },
          });
        }
        expect(
          url === workspace + '/compatible-mode/v1/chat/completions',
          'unexpected destination',
        );
        const payload = JSON.parse(init.body);
        const parts = payload.messages[0].content;
        const report = classReportSchema();
        const info = {
          id: t.uri,
          usage: { prompt_tokens: 10, completion_tokens: 20, private: t.uri },
        };
        if (typeof parts === 'string') {
          t.synth++;
          expect(
            !parts.includes('oss://') &&
              !init.headers['X-DashScope-OssResourceResolve'],
            'leaked into synthesis',
          );
          return Response.json({
            choices: [{ message: { content: JSON.stringify(report) } }],
          });
        }
        t.chats++;
        expect(
          parts[0].input_audio.data === t.uri &&
            parts[0].input_audio.format === t.format &&
            payload.model === t.models.at(-1),
          'wrong reference',
        );
        expect(
          init.headers['X-DashScope-OssResourceResolve'] === 'enable' &&
            payload.max_tokens === 16384,
          'wrong parameters',
        );
        if (t.mode === 'fail')
          return new Response('test-signature', { status: 502 });
        const output = {
          transcript: [{ role: '学生', text: 'Hello', seconds: 0 }],
          observation: '学习',
          inference: '未知',
        };
        if (t.mode === 'page' || t.mode === 'homework') {
          const quote =
            t.mode === 'page'
              ? 'Today we finished page 63.'
              : 'Tomorrow we will be reading page 64.';
          Object.assign(report, {
            pageUse: 'current',
            currentPage: t.mode === 'page' ? '63' : '64',
            pageQuote: quote,
          });
          output.transcript.push({ role: '老师', text: quote, seconds: 0.8 });
        }
        if (t.mode !== 'missing') output.report = report;
        const chunk = {
          ...info,
          choices: [
            {
              finish_reason: t.mode === 'limit' ? 'length' : 'stop',
              delta: { content: JSON.stringify(output) },
            },
          ],
        };
        return new Response(
          'data: ' + JSON.stringify(chunk) + '\n\ndata: [DONE]\n\n',
          { headers: { 'content-type': 'text/event-stream' } },
        );
      };
    },
    { key, workspace },
  );
  const select = async (n) => {
    await page.evaluate(async (n) => {
      const buf = new Float32Array(16000);
      buf[123] = n / 100;
      const blob = wavChunk(
        { numberOfChannels: 1, getChannelData: () => buf },
        0,
        1,
      );
      fixture.format = 'wav';
      fixture.hash = await digest(await blob.arrayBuffer());
      const dt = new DataTransfer();
      dt.items.add(new File([blob], 'private.wav', { type: 'audio/wav' }));
      $('recording').files = dt.files;
      $('recording').dispatchEvent(new Event('change'));
    }, n);
    await page.check('#audioOptions-consent');
  };
  const counts = () =>
    page.evaluate(() => [
      fixture.policy,
      fixture.uploads,
      fixture.chats,
      fixture.synth,
    ]);
  const start = async (mode) => {
    await page.evaluate((m) => (fixture.mode = m), mode);
    await page.click('#analyze');
    if (mode === 'cancel') {
      await page.waitForFunction(() =>
        $('recordStatus').textContent.includes('正在上传'),
      );
      await page.click('#cancelJob');
    }
    await page.waitForFunction(() => !$('analyze').disabled);
    return page.textContent('#recordStatus');
  };
  await select(1);
  allow = false;
  assert.match(await start('ok'), /取消付费/);
  allow = true;
  assert.match(await start('unsafe'), /已阻止上传/);
  assert.match(await start('offline'), /VPN/);
  assert.match(await start('cancel'), /已取消/);
  assert.deepEqual(await counts(), [3, 2, 0, 0]);
  assert.match(await start('fail'), /502/);
  assert.deepEqual(await counts(), [4, 3, 1, 0]);
  assert.ok(
    await page.evaluate(async () => {
      const refs = (await allRecords('syncLocal')).filter((r) => r.uri);
      const sealed = JSON.stringify(await rawRead('sealed', 'getAll'));
      const exportText = await (await makeBackup(false)).text();
      return (
        refs.length === 1 &&
        refs[0].uri === fixture.uri &&
        ![sealed, exportText, document.body.innerText].some(
          (s) => s.includes('oss://') || s.includes('test-signature'),
        )
      );
    }),
  );
  assert.match(await start('limit'), /输出达到上限/);
  assert.match(await start('ok'), /报告已保存/);
  assert.match(await start('ok'), /历史分析/);
  assert.deepEqual(await counts(), [4, 3, 3, 0]);
  assert.ok(
    await page.evaluate(
      async () =>
        !(await allRecords('syncLocal')).some((r) => r.uri) &&
        !(await (await makeBackup(true)).text()).includes('oss://') &&
        state.events.some(
          (e) => e.analysis?.[0].transcript[0].text === 'Hello',
        ),
    ),
  );
  await select(2);
  await start('fail');
  await page.evaluate(async () => {
    const row = (await allRecords('syncLocal')).find((r) => r.uri);
    await put('syncLocal', { ...row, created: 0 });
  });
  await start('fail');
  await page.check('#audioOptions-reupload');
  await start('fail');
  const newKey = fakeKey();
  await setKey(page, newKey);
  await page.evaluate((k) => (fixture.key = k), newKey);
  await page.click('nav [data-view="classroom"]');
  assert.match(await start('missing'), /报告已保存/);
  assert.deepEqual(await counts(), [8, 7, 7, 1]);
  await select(3);
  await page.check('#audioOptions-compare');
  assert.match(await start('ok'), /报告已保存/);
  assert.deepEqual(await counts(), [10, 9, 9, 2]);
  await page.click('nav [data-view="books"]');
  await page.fill('#bookForm-name', 'Test book');
  await page.fill('#bookForm-progress', '第 62 页');
  await page.click('#saveBook');
  await page.waitForFunction(
    () => !!$('bookId').value && !$('saveBook').disabled,
  );
  const bookId = await page.inputValue('#bookId');
  await page.click('nav [data-view="classroom"]');
  await page.selectOption('#recordCourse', bookId);
  assert.equal(await page.inputValue('#classForm-courseId'), bookId);
  await page.uncheck('#audioOptions-compare');
  await select(4);
  assert.match(await start('page'), /报告已保存/);
  assert.match(await page.textContent('#progressReview'), /录音自动更新/);
  assert.equal(await page.inputValue('#bookForm-progress'), '第 63 页');
  assert.match(await page.textContent('#progressHistory'), /第 62 页/);
  await page.click('#planAfterClass');
  assert.equal(await page.inputValue('#dailyForm-courseId'), bookId);
  await page.click('nav [data-view="classroom"]');
  await select(5);
  await start('homework');
  assert.equal(await page.inputValue('#bookForm-progress'), '第 63 页');
  assert.equal(await page.inputValue('#progressReview input'), '');
  await page.fill('#progressReview input', '64');
  await page.click('#progressReview .primary');
  await page.waitForFunction(() => $('bookForm-progress').value === '第 64 页');
  assert.match(await page.textContent('#progressReview'), /家长核对/);
  assert.match(await start('homework'), /历史分析/);
  assert.equal(await page.evaluate(() => state.books[0].history.length), 2);
  await page.selectOption('#recordCourse', '');
  await select(6);
  await start('page');
  assert.equal(await page.inputValue('#progressReview select'), '');
  assert.equal(await page.inputValue('#bookForm-progress'), '第 64 页');
  assert.equal(await page.evaluate(() => state.books[0].history.length), 2);
  await page.evaluate(async () => {
    await put('textbooks', {
      id: 'legacy-book',
      name: 'Legacy',
      progress: 'last recorded 20–24, skipped a chapter',
    });
    await refresh();
    $('bookId').value = 'legacy-book';
    await selectBook();
  });
  await page.click('nav [data-view="books"]');
  assert.equal(await page.inputValue('#bookForm-progress'), '');
  assert.match(await page.textContent('#progressHistory'), /skipped a chapter/);
  await page.click('#saveBook');
  await page.waitForFunction(() => !$('saveBook').disabled);
  assert.match(
    await page.evaluate(
      async () => (await get('textbooks', 'legacy-book')).progress,
    ),
    /skipped a chapter/,
  );
  await page.fill('#bookForm-progress', '25');
  await page.click('#saveBook');
  await page.waitForFunction(() => !$('saveBook').disabled);
  assert.equal(await page.inputValue('#bookForm-progress'), '第 25 页');
  assert.match(await page.textContent('#progressHistory'), /skipped a chapter/);
  console.log(
    'PASS confirmed teacher page, manual correction, retained history, replay guard and no unselected book updates',
  );
  assert.deepEqual(await page.evaluate(() => fixture.errors), []);
  assert.deepEqual(errors, []);
  console.log(
    'PASS whole recording: budget, raw upload, policy isolation, abort, network, length, encrypted reuse, expiry, rotation, single call, synthesis and comparison',
  );
} finally {
  await browser.close();
  server.close();
}
