import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { chromium } from 'playwright-core';
import { serve } from './serve.js';
import { virtualPRF, setupLocal, unlockLocal } from './local-helpers.js';
const server = await serve();
const browser = await chromium.launch({
  channel: process.env.CHROME_CHANNEL || 'chrome',
});
const errors = [];
const url = 'http://localhost:' + server.address().port;
async function fresh() {
  const page = await browser.newPage({
    viewport: { width: 375, height: 812 },
    serviceWorkers: 'block',
    acceptDownloads: true,
  });
  page.on('dialog', (d) => d.accept());
  page.on('pageerror', (e) => errors.push(e.message));
  await page.route('https://**', (route) => route.abort());
  await virtualPRF(page);
  await page.goto(url);
  await setupLocal(page);
  return page;
}
try {
  const page = await fresh();
  const wait = (fn) => page.waitForFunction(fn, null, { timeout: 7000 });
  await page.evaluate(async () => {
    await put('profile', {
      id: 'student',
      basic: 'Test student',
      review: [{ word: 'read', status: 'unknown', note: 'short' }],
      shortcut: 'private_marker',
      history: [{ token: 'private_marker' }],
    });
    await put(
      'learningEvents',
      eventRecord('classroom_analysis', 'demo report', {
        eventDate: '2026-12-13',
        analysis: [
          {
            transcript: [{ role: 'student', text: 'raw_marker' }],
            token: 'private_marker',
          },
        ],
        usage: 'private_marker',
      }),
    );
    await put(
      'learningEvents',
      eventRecord('textbook_progress', 'historic', {
        eventDate: '',
        period: '2026年12月6日至12月10日期间',
      }),
    );
    await put(
      'learningEvents',
      eventRecord('parent_feedback', 'unknown', {
        eventDate: '',
        period: '历史讨论',
      }),
    );
    await put(
      'learningEvents',
      eventRecord('generation_log', 'private_marker'),
    );
    await put('lessons', {
      id: 'test',
      text: 'Go to school.',
      questions: 'What? | School.',
      speaking: 'Retell.',
      createdAt: now(),
      date: '2026-12-12',
      audioId: 'private_marker',
    });
    await refresh();
    profileUI();
    view('memory');
  });
  assert.deepEqual(
    await page
      .locator('#timeline > details')
      .evaluateAll((ds) => ds.map((d) => d.dataset.month)),
    ['2026-12', '日期不详'],
  );
  assert.equal(await page.locator('#words input[type=date]').count(), 0);
  await page.getByRole('button', { name: '添加复习项' }).click();
  await page
    .getByRole('textbox', { name: '复习词汇或知识点' })
    .last()
    .fill('listen');
  await page.click('#saveProfile');
  await wait(() => state.profile.review.some((w) => w.word === 'listen'));
  await page.selectOption('#periodType', '年');
  await page.fill('#periodEnd', '2026-12-14');
  await page.evaluate(() => {
    provider.chat = async ({ prompt, validate }) => ({
      value: validate({
        summary:
          prompt.includes('demo report') && !prompt.includes('raw_marker')
            ? 'observed'
            : 'invalid',
      }),
    });
  });
  await page.click('#summarize');
  await wait(() => $('periodDraft').value === 'observed');
  assert.equal(
    await page.evaluate(() =>
      state.events.some((e) => e.type === 'period_summary'),
    ),
    false,
  );
  await page.click('#savePeriod');
  await wait(() => state.events.some((e) => e.type === 'period_summary'));
  await page.click('nav [data-view="books"]');
  await page.fill('#bookForm-name', 'Demo');
  await page.click('#saveBook');
  await wait(() => state.books.length === 1);
  const source = await browser.newPage();
  await source.setContent(
    '<style>section{break-after:page}</style><section>cover</section><section>first</section><section>second</section><section>third</section><section>fourth</section>',
  );
  const pdf = await source.pdf();
  await source.close();
  await page.setInputFiles('#pdf', {
    name: 'test.pdf',
    mimeType: 'application/pdf',
    buffer: pdf,
  });
  await wait(() => !!$('pdfChoice').value);
  await page.selectOption('#pdfMode', 'whole');
  await page.fill('#pages-start', '2');
  await page.fill('#pdfSkip', '4');
  const mock = async () =>
    page.evaluate(() => {
      window.calls = 0;
      provider.chat = async ({ validate }) => {
        window.calls++;
        if (window.calls === 1 && window.failOnce)
          throw Error('API HTTP 403，private_marker');
        if (window.pauseOnce) {
          $('pausePdf').click();
          window.pauseOnce = false;
        }
        return {
          value: validate({
            name: 'Demo',
            text: 'example',
            unit: '1',
            lesson: '1',
            grammar: '',
            goals: '',
            vocabulary: '',
            patterns: '',
          }),
        };
      };
    });
  await mock();
  await page.evaluate(async () => {
    await put('usage', {
      id: 'testbudget',
      task: '教材解析',
      cost: 11,
      date: today(),
    });
    Object.defineProperty(navigator, 'wakeLock', {
      value: {
        request: async () => ({
          addEventListener() {},
          release: async () => {
            window.released = true;
          },
        }),
      },
      configurable: true,
    });
  });
  await page.click('#parsePage');
  await wait(
    () => !tasks.size && $('pdfStatus').textContent.includes('已达预算'),
  );
  assert.equal(await page.evaluate(() => window.calls), 0);
  assert.equal(await page.evaluate(() => window.released), true);
  await page.evaluate(async () => {
    await removeRecord('usage', 'testbudget');
    window.pauseOnce = true;
  });
  await page.click('#resumePdf');
  await wait(() => !tasks.size && !$('resumePdf').hidden);
  assert.equal(await page.evaluate(() => window.calls), 1);
  const oldPdf = await page.inputValue('#pdfChoice');
  const newPdf = 'pdf:target:' + oldPdf.split(':').at(-1);
  await page.evaluate(async (next) => {
    await put('textbooks', {
      id: 'target',
      name: 'Target',
      progress: '第 52 页',
    });
    await put('textbooks', {
      id: next + ':2',
      courseId: 'target',
      name: 'Existing',
    });
    await refresh();
  }, newPdf);
  await page.click('#transferPanel summary');
  await page.selectOption('#transferTarget', 'target');
  await page.click('#transferPdf');
  await wait(() => $('transferStatus').textContent.includes('已停止转移'));
  assert.ok(
    await page.evaluate(async (id) => !!(await get('files', id))?.blob, oldPdf),
  );
  await page.evaluate(
    async (id) => removeRecord('textbooks', id + ':2'),
    newPdf,
  );
  await page.click('#transferPdf');
  await wait(() => $('transferStatus').textContent.includes('已转移 1 页'));
  assert.equal(await page.inputValue('#pdfChoice'), newPdf);
  assert.deepEqual(
    await page.evaluate(
      async ([oldId, id]) => {
        const row = await get('textbooks', id + ':2');
        const job = await get('syncLocal', pdfKey(id));
        return [
          row.courseId,
          row.page,
          !!(await get('files', row.imageId))?.blob,
          !!(await get('files', id))?.blob,
          !!(await get('files', oldId)),
          !!(await get('syncLocal', pdfKey(oldId))),
          job.todo,
          window.calls,
        ];
      },
      [oldPdf, newPdf],
    ),
    ['target', '1', true, true, false, false, [3, 5], 1],
  );
  await page.reload();
  await unlockLocal(page);
  await page.evaluate(async () => {
    $('bookId').value = 'target';
    await selectBook();
  });
  await mock();
  await page.evaluate(() => {
    view('books');
    window.failOnce = true;
  });
  await page.click('#resumePdf');
  await wait(() => !tasks.size && !$('retryPdf').hidden);
  assert.match(
    await page.innerText('#pdfIssues'),
    /PDF 第 3 页.*教材第 2 页.*403/,
  );
  assert.doesNotMatch(await page.innerText('#pdfIssues'), /private_marker/);
  await page.evaluate(() => pdfStatus());
  assert.match(await page.innerText('#pdfIssues'), /403/);
  await page.click('#resumePdf');
  await wait(() => !tasks.size && $('resumePdf').hidden);
  assert.equal(await page.evaluate(() => window.calls), 2);
  assert.match(await page.innerText('#pdfIssues'), /403/);
  await page.click('#retryPdf');
  await wait(() => !tasks.size && $('retryPdf').hidden);
  assert.equal(await page.evaluate(() => window.calls), 3);
  assert.equal(await page.textContent('#pdfIssues'), '');
  const diagnostic = await page.evaluate(() =>
    [
      '模型输出校验失败 · 测试',
      '百炼请求未取得 HTTP 响应',
      'API HTTP 429，测试',
      'unknown private_marker',
    ].map((m) => pdfFailure(Error(m))),
  );
  assert.match(diagnostic[0], /JSON/);
  assert.match(diagnostic[1], /网络/);
  assert.match(diagnostic[2], /限流/);
  assert.doesNotMatch(diagnostic[3], /private_marker/);
  assert.deepEqual(
    await page.evaluate(() =>
      state.books
        .filter((b) => b.courseId)
        .map((b) => b.page)
        .sort(),
    ),
    ['1', '2', '4'],
  );
  await page.locator('#bookList details summary').first().click();
  await page.locator('#bookList input').first().check();
  await page.click('#verifyPages');
  await wait(() =>
    state.books.some(
      (b) => b.courseId && b.verificationStatus === 'parent_confirmed',
    ),
  );
  console.log(
    'PASS real multi-page PDF rendering, skip, pause, reload, resume, separate failure retry and verification',
  );
  // Edit the second page while the first page remains expanded.
  const second = page.locator('#bookList details').nth(1);
  await second.locator('summary').click();
  await second.getByText('编辑', { exact: true }).click();
  await page.fill('#material-text', 'Manual change');
  await page.click('#saveMaterial');
  await wait(() => !$('saveMaterial').disabled);
  assert.equal(await second.locator('pre').isVisible(), true);
  assert.match(await second.innerText(), /Manual change/);
  await page.evaluate(() => {
    window.calls = 0;
    window.failOnce = true;
  });
  await second.getByText('重新解析', { exact: true }).click();
  await wait(() => window.calls === 1 && !pdfRunning && !tasks.size);
  assert.match(await second.innerText(), /Manual change/);
  await second.getByText('重新解析', { exact: true }).click();
  await wait(() => window.calls === 2 && !pdfRunning && !tasks.size);
  assert.doesNotMatch(await second.innerText(), /Manual change/);
  assert.equal(await page.evaluate(() => window.calls), 2);
  await page.selectOption('#pdfMode', 'selection');
  await page.fill('#pages-start', '3');
  await page.fill('#pages-printed', '2');
  await page.fill('#pages-count', '1');
  await page.check('#redoPages');
  await page.click('#parsePage');
  await wait(() => window.calls === 3 && !tasks.size && !pdfRunning);
  assert.equal(await page.evaluate(() => window.calls), 3);
  assert.equal(await page.isChecked('#redoPages'), false);
  await second.getByText('删除', { exact: true }).click();
  await wait(() => !pdfRunning && state.books.length === 4);
  assert.equal(
    await page.evaluate(async (id) => !!(await get('files', id))?.blob, newPdf),
    true,
  );
  await page.click('nav [data-view="options"]');
  await page.click('#portable > summary');
  const download = async (id) => {
    await page.check('#allowPlain');
    const promise = page.waitForEvent('download', { timeout: 6000 });
    await page.click('#' + id);
    const d = await promise;
    return readFile(await d.path(), 'utf8');
  };
  const json = await download('portableJson');
  assert.doesNotMatch(
    json,
    /private_marker|raw_marker|imageId|pdfId|shortcut|apiKey/,
  );
  assert.equal(JSON.parse(json).data.textbooks.length, 3);
  assert.equal(await page.isChecked('#allowPlain'), false);
  const markdown = await download('portableMd');
  assert.match(markdown, /Test student/);
  assert.doesNotMatch(markdown, /private_marker|raw_marker/);
  await page.check('#withTranscript');
  const extra = await download('portableJson');
  assert.match(extra, /raw_marker/);
  assert.doesNotMatch(extra, /private_marker/);
  await page.click('nav [data-view="books"]');
  await page.locator('#pdfPanel details').last().locator('summary').click();
  await page.click('#deletePdf');
  await wait(() => !pdfRunning && state.books.length === 2);
  assert.equal(
    await page.evaluate(async (id) => !!(await get('files', id)), newPdf),
    false,
  );
  const other = await fresh();
  await other.click('nav [data-view="options"]');
  const importJson = async (s) =>
    other.setInputFiles('#backupFile', {
      name: 'student.json',
      mimeType: 'application/json',
      buffer: Buffer.from(s),
    });
  await importJson(json.replace('Test student', 'different'));
  await other.waitForFunction(() =>
    $('toast').textContent.includes('校验失败'),
  );
  await importJson(json);
  await other.waitForSelector('#merge');
  assert.equal(await other.isVisible('#replace'), false);
  await Promise.all([other.waitForEvent('load'), other.click('#merge')]);
  await unlockLocal(other);
  assert.deepEqual(
    await other.evaluate(() => [
      state.profile.basic,
      state.lessons[0].questions,
      state.books.length,
      state.events.some((e) => e.type === 'period_summary'),
      document.documentElement.scrollWidth <= innerWidth,
    ]),
    ['Test student', 'What? | School.', 3, true, true],
  );
  await other.click('nav [data-view="books"]');
  await other.locator('#bookManagement summary').click();
  const existing = await other.inputValue('#bookId');
  await other.click('#archiveBook');
  await other.waitForFunction((id) => $('archivedBook').value === id, existing);
  assert.equal(
    await other
      .locator('#bookId option')
      .evaluateAll((opts, id) => opts.some((o) => o.value === id), existing),
    false,
  );
  await other.click('#restoreBook');
  await other.waitForFunction((id) => $('bookId').value === id, existing);
  await other.click('#addShanghaiBook');
  await other.waitForFunction(
    () => $('bookForm-name').value === '上海小学四年级英语',
  );
  await other.click('#addShanghaiBook');
  await other.waitForFunction(
    () => $('bookId').value === 'shanghai-primary-english-grade-4',
  );
  assert.equal(
    await other.evaluate(
      () =>
        state.books.filter((b) => b.id === 'shanghai-primary-english-grade-4')
          .length,
    ),
    1,
  );

  await other.evaluate(async () => {
    await transact('textbooks', 'readwrite', (s) => {
      for (let i = 1; i <= 200; i++)
        s('textbooks').put({
          id: 'bulk-' + i,
          courseId: 'shanghai-primary-english-grade-4',
          name: 'Page ' + i,
          page: String(i),
          unit: i <= 10 ? 'Unit Alpha' : 'Unit Beta',
          text: 'Example page.',
          verificationStatus: 'pending',
          date: '',
        });
      s('textbooks').put({
        id: 'bulk-other',
        courseId: $('archivedBook').value || 'another-course',
        name: 'Other',
        verificationStatus: 'pending',
      });
    });
    await refresh();
  });
  await other.selectOption('#materialFilter', 'pending');
  await other.fill('#bookSearch', 'Unit Alpha');
  assert.equal(
    await other.locator('#verifyFilteredPages').textContent(),
    '批量核实 10 条',
  );
  await other.click('#verifyFilteredPages');
  await other.waitForFunction(
    () => !$('verifyFilteredPages').disabled && $('verifyFilteredPages').hidden,
  );
  await other.fill('#bookSearch', '');
  assert.equal(
    await other.locator('#verifyFilteredPages').textContent(),
    '批量核实 190 条',
  );
  await other.click('#verifyFilteredPages');
  await other.waitForFunction(
    () => !$('verifyFilteredPages').disabled && $('verifyFilteredPages').hidden,
  );
  assert.deepEqual(
    await other.evaluate(() => [
      state.books.filter(
        (b) =>
          b.courseId === 'shanghai-primary-english-grade-4' &&
          b.verificationStatus === 'parent_confirmed' &&
          b.date === '',
      ).length,
      state.books.find((b) => b.id === 'bulk-other').verificationStatus,
    ]),
    [200, 'pending'],
  );
  const bulkDedupe = await other.evaluate(async () => {
    const courseId = $('bookId').value;
    const partial = 'pdf:' + courseId + ':partial',
      complete = 'pdf:' + courseId + ':complete';
    await transact(['files', 'textbooks'], 'readwrite', (s) => {
      for (const [pdfId, name] of [
        [partial, 'Sample PDF'],
        [complete, 'Complete PDF'],
      ]) {
        s('files').put({
          id: pdfId,
          name,
          courseId,
          blob: new Blob(['fictional pdf']),
        });
        for (let n = 1; n <= 44; n++) {
          const row = {
            id: pdfId + ':' + n,
            courseId,
            pdfId,
            pdfPage: n,
            page: String(n),
            name: 'Lesson ' + n,
            text:
              n === 44
                ? name + ' has different text on the final page.'
                : 'Same fictional textbook page original text ' + n,
            verificationStatus:
              pdfId === partial ? 'parent_confirmed' : 'pending',
            ...(pdfId === partial && n === 1
              ? {
                  history: [{ text: 'Manual edit history' }],
                  date: '2026-12-10',
                }
              : {}),
          };
          s('textbooks').put(row);
        }
      }
    });
    await refresh();
    await selectBook();
    return { partial, complete };
  });
  await other.click('#dedupePages');
  await other.waitForFunction(() =>
    $('dedupeSummary').textContent.includes('找到 44 组'),
  );
  assert.equal(
    await other.locator('#dedupeGroups input[type=checkbox]:checked').count(),
    43,
  );
  assert.equal(await other.locator('#dedupeGroups section').count(), 44);
  await other.check('#dedupeApproval');
  await other.click('#applyDedupe');
  await other.waitForFunction(() =>
    $('toast').textContent.includes('移除了 43 条'),
  );
  assert.deepEqual(
    await other.evaluate(async ({ partial, complete }) => {
      const keeper = await get('textbooks', partial + ':1');
      const duplicate = await get('textbooks', complete + ':1');
      return [
        keeper.verificationStatus,
        keeper.date,
        keeper.history.length,
        keeper.mergedPdfPageIds.includes(complete + ':1'),
        !!duplicate,
        !!(await get('files', partial))?.blob,
        !!(await get('files', complete))?.blob,
        !!(await get('textbooks', complete + ':44')),
      ];
    }, bulkDedupe),
    ['parent_confirmed', '2026-12-10', 2, true, false, true, true, true],
  );
  // Use the normal PDF planner to ensure the removed duplicate will not be
  // processed again when the full book is resumed.
  const plan = await other.evaluate(async (complete) => {
    $('pdfChoice').value = complete;
    $('pdfMode').value = 'selection';
    $('pages-start').value = '1';
    $('pages-printed').value = '1';
    $('pages-count').value = '2';
    const realPdfDocument = pdfDocument;
    pdfDocument = async () => ({ numPages: 44 });
    try {
      const result = await planPdf(complete, 'new');
      return [!!result, (await get('syncLocal', pdfKey(complete))).skipped];
    } finally {
      pdfDocument = realPdfDocument;
    }
  }, bulkDedupe.complete);
  assert.deepEqual(plan, [false, 2]);
  await other.selectOption('#bookId', existing);
  await other.click('#dedupePages');
  await other.waitForFunction(() =>
    $('dedupeSummary').textContent.includes('未找到'),
  );
  assert.equal(await other.isVisible('#dedupeDialog'), true);
  assert.equal(await other.isDisabled('#applyDedupe'), true);
  await other.click('#closeDedupe');
  const offset = await other.evaluate(() => {
    const courseId = 'offset';
    const make = (id, page, pdfId) => ({
      id,
      page,
      courseId,
      pdfId,
      text: 'This is a unique long sample for identifying the page.',
    });
    return duplicateMaterialGroups(
      [
        make('manual', '85'),
        make('p:2', '93', 'p'),
        {
          id: 'other',
          courseId: 'elsewhere',
          text: 'This is a unique long sample for identifying the page.',
        },
      ],
      courseId,
    ).map(({ pages, matched, items }) => [pages, matched, items.length]);
  });
  assert.deepEqual(offset, [[[85, 93], false, 2]]);
  await other.evaluate(() => {
    const issues = Array.from({ length: 295 }, (_, i) => ({
      table: 'textbooks',
      id: 'mock-' + i,
      choices: [
        { name: 'Local Page ' + i, text: 'A'.repeat(15000) },
        { name: 'Cloud Page ' + i, text: 'B'.repeat(15000) },
      ],
      fingerprint: String(i),
      localChoice: 0,
      remoteChoices: [1],
    }));
    issues.push({
      table: 'learningEvents',
      id: 'multi-head',
      choices: [
        { content: '本地课记' },
        { content: '云端甲' },
        { content: '云端乙' },
      ],
      fingerprint: 'multi-head',
      localChoice: 0,
      remoteChoices: [1, 2],
    });
    showIssues(issues);
    view('options');
  });
  assert.equal(await other.locator('#cloudIssues details').count(), 10);
  assert.equal(await other.locator('#cloudIssues pre').count(), 0);
  await other.locator('#cloudIssues details summary').first().click();
  await other.waitForFunction(
    () => $('cloudIssues').querySelectorAll('pre').length === 2,
  );
  await other
    .getByRole('combobox', { name: '冲突处理范围' })
    .selectOption('table:textbooks');
  await other
    .getByRole('button', { name: '批量选择 295 条', exact: true })
    .click();
  await other.getByRole('button', { name: '下一页', exact: true }).click();
  assert.match(
    await other.locator('#cloudIssues details summary').first().textContent(),
    /已选 本机/,
  );
  await other
    .getByRole('combobox', { name: '冲突处理范围' })
    .selectOption('table:learningEvents');
  await other
    .getByRole('combobox', { name: '批量选择规则' })
    .selectOption('remote');
  assert.equal(
    await other
      .getByRole('button', { name: '批量选择 0 条', exact: true })
      .isDisabled(),
    true,
  );
  await other.locator('#cloudIssues details summary').first().click();
  await other
    .getByRole('combobox', { name: /为「学习记录」选择版本/ })
    .selectOption('v2');
  assert.equal(
    await other
      .getByRole('button', { name: '应用 296 条选择并同步', exact: true })
      .isEnabled(),
    true,
  );
  await other.evaluate(() => showIssues([]));
  await other.click('nav [data-view="books"]');
  const imports = await other.evaluate(async () => {
    const pdfs = [
      new File([new Uint8Array([0x25, 1, 2])], 'one.pdf', {
        type: 'application/pdf',
      }),
      new File([new Uint8Array([0x25, 1, 3])], 'two.pdf', {
        type: 'application/pdf',
      }),
    ];
    await importBookPdfs(pdfs, true);
    const choice = $('pdfChoice').value;
    const originalPdfDocument = pdfDocument;
    try {
      pdfDocument = async () => ({ numPages: 3 });
      const plan = await planPdf(choice, 'new');
      return [
        plan.j.start,
        plan.j.printed,
        plan.work,
        plan.j.booklet,
        [...$('pdfChoice').options].filter((x) => x.dataset.booklet === 'yes')
          .length,
        $('pages').hidden,
      ];
    } finally {
      pdfDocument = originalPdfDocument;
    }
  });
  assert.deepEqual(imports, [1, 1, [1, 2, 3], 'two.pdf', 2, true]);
  await other.evaluate(async () => {
    await transact('textbooks', 'readwrite', (s) => {
      for (const [id, name, edition] of [
        ['alpha', 'Sample Reader', 'Book 1'],
        ['beta', 'Sample Reader', 'Book 2'],
      ]) {
        s('textbooks').put({ id, name, edition, progress: '第 3 页' });
        s('textbooks').put({
          id: id + '-page',
          courseId: id,
          name: 'Sample Lesson',
          page: '3',
          date: today(),
          verificationStatus: 'parent_confirmed',
          vocabulary:
            'KEY VOCABULARY 关键词汇、TIME EXPRESSIONS 时间表达法\nread',
          grammar: 'GRAMMAR FOCUS 语法重点：simple past',
          patterns: 'Did you go?',
        });
      }
      s('textbooks').put({
        id: 'alpha-booklet',
        courseId: 'alpha',
        name: 'Example',
        booklet: 'Level A/Example.pdf',
        page: '1',
        date: today(),
        verificationStatus: 'parent_confirmed',
        vocabulary: 'learn',
      });
    });
    await put('textbooks', {
      id: 'alpha-old',
      courseId: 'alpha',
      name: 'Older reference',
      page: '30',
      date: shift(today(), -24),
      verificationStatus: 'parent_confirmed',
      vocabulary: 'library',
    });
    const profile = await get('profile', 'student');
    await put('profile', {
      ...profile,
      review: [{ word: 'compare', status: 'review' }],
    });
    await refresh();
    view('daily');
  });
  await other.click('#previewContext');
  const references = await other.locator('#contextSize ul').first().innerText();
  assert.match(references, /Sample Reader Book 1 · 教材印刷页 3/);
  assert.match(references, /Sample Reader Book 2 · 教材印刷页 3/);
  assert.match(
    references,
    /Sample Reader Book 1 · Example\.pdf · 小册子页码 1/,
  );
  const recent = await other.locator('#contextSize ul').last().innerText();
  assert.match(recent, /Sample Reader Book 2 · 教材印刷页 3/);
  const language = other.locator('#contextSize .contextLanguage');
  assert.equal(await language.isVisible(), true);
  assert.equal(await other.locator('#prompt').isVisible(), false);
  await other.click('#promptDetails summary');
  const prompt = await other.locator('#prompt').inputValue();
  const guidance = await other.locator('#promptGuidance').innerText();
  assert.match(guidance, /KEY VOCABULARY.*TIME EXPRESSIONS/);
  assert.ok(prompt.includes(guidance));
  assert.match(prompt, /## 教学任务\n- 你是儿童英语教师/);
  assert.match(
    prompt,
    /## 输出格式[\s\S]*\n\n## 本次教学上下文[\s\S]*\n  "student"/,
  );
  assert.equal(await other.locator('#prompt').isVisible(), true);
  const recentFocus = language
    .locator('dt')
    .filter({ hasText: '近期及指定范围' })
    .locator('xpath=following-sibling::dd[1]');
  assert.deepEqual(
    (await recentFocus.innerText()).replace('词汇 · ', '').split('、').sort(),
    ['learn', 'read'],
  );
  assert.match(await language.innerText(), /^语法 · simple past$/m);
  assert.match(await language.innerText(), /^核心句型 · Did you go\?$/m);
  assert.match(prompt, /"grammar": "simple past"/);
  assert.match(prompt, /"patterns": "Did you go\?"/);
  assert.doesNotMatch(
    await language.innerText(),
    /KEY VOCABULARY|TIME EXPRESSIONS|GRAMMAR FOCUS/,
  );
  assert.match(await language.innerText(), /本次抽到的旧知\s+词汇 · library/);
  assert.match(await language.innerText(), /薄弱点与待复习词\s+词汇 · compare/);
  await other.fill('#dailyForm-focus', 'because');
  await other.click('#previewContext');
  assert.match(await language.innerText(), /手填重点 · because/);
  assert.deepEqual(errors, []);
  console.log(
    'PASS timeline, review, summary, fresh PRF downloads, transcript opt-in, checksum, independent new-family restore',
  );
} finally {
  await browser.close();
  server.close();
}
