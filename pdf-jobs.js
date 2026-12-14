'use strict';
let activityTick;
$('stayActive').checked = false;
on('stayActive', taskState, 'change');
let pdfRunning = false,
  pdfPause = false,
  screenHandle,
  screenPending = false;
function releaseScreen() {
  const old = screenHandle;
  screenHandle = null;
  old?.release().catch(() => {});
}
function taskState() {
  const active = tasks.size && !document.hidden && localKeys;
  clearInterval(activityTick);
  if (active && $('stayActive').checked) {
    activityTick = setInterval(() => {
      if (
        !localKeys ||
        document.hidden ||
        !tasks.size ||
        !$('stayActive').checked ||
        remainingTime() <= 0
      )
        return;
      lastUsed = Date.now();
      scheduleLock();
    }, 15000);
  }
  $('jobTitle').textContent = tasks.size
    ? '任务中心 · ' + tasks.size + ' 项进行中'
    : '任务中心';
  $('wakeInfo').textContent = active
    ? screenHandle
      ? '屏幕常亮已开启'
      : '请保持屏幕点亮，系统可能限制常亮'
    : '开始任务时将尝试保持屏幕常亮。';
  if (!active) releaseScreen();
  else if (navigator.wakeLock && !screenHandle && !screenPending) {
    screenPending = true;
    navigator.wakeLock
      .request('screen')
      .then((h) => {
        if (!tasks.size || document.hidden || !localKeys) return h.release();
        screenHandle = h;
        $('wakeInfo').textContent = '屏幕常亮已开启';
        h.addEventListener('release', () => {
          if (screenHandle === h) {
            screenHandle = null;
            $('wakeInfo').textContent = '常亮已释放，请保持屏幕点亮';
          }
        });
      })
      .catch(() => {})
      .finally(() => {
        screenPending = false;
      });
  }
  if (!tasks.size && localKeys && state.books) jobListUI().catch(showError);
}
document.addEventListener('visibilitychange', () => {
  if (localKeys) taskState();
});
const pdfKey = (id) => 'pdf-job:' + id;
// Keep only local, predefined descriptions. API responses may contain student data.
function pdfFailure(error) {
  const message = String(error?.message || '');
  if (error?.name === 'AbortError') return '已取消，已发出的请求可能计费';
  if (error?.name === 'QuotaExceededError')
    return '本机存储不足，请先备份并释放设备空间';
  if (message === '教材结果未能写入本机')
    return '已收到解析结果，但本机保存失败，请检查解锁状态和存储空间';
  if (/本机百炼密钥|未配置密钥|本机密钥/.test(message))
    return '请在设置中检查本机百炼密钥';
  if (/已锁定/.test(message)) return '本机已锁定，请重新解锁';
  if (/预算/.test(message)) return '请检查本月教材和合计预算';
  if (/有 API 请求/.test(message)) return '请等其他 API 任务结束后再试';
  const http = message.match(/^API HTTP (\d{3})\b/);
  if (http) {
    const advice = {
      400: '请核对模型是否支持图片、JSON 模式及当前参数',
      401: '请核对本机 API Key 和业务空间地域',
      403: '请核对业务空间的模型权限、停服状态及账单',
      404: '请核对教材视觉模型名称和服务地址',
      413: '页面图片过大，请降低 PDF 分辨率',
      429: '请检查限流和额度，稍后再试',
    };
    return (
      'HTTP ' +
      http[1] +
      '，' +
      (advice[http[1]] || '请检查百炼服务状态及业务空间配置')
    );
  }
  if (/未取得 HTTP 响应|设备当前离线|Load failed|Failed to fetch/.test(message))
    return '未收到百炼响应，请检查网络、VPN 和跨域限制，计费状态未知';
  if (/连接中断|响应中断/.test(message))
    return '读取百炼结果时连接中断，可能已计费';
  if (/模型输出达到上限/.test(message))
    return '输出被截断，请核对设置中的 max_tokens';
  if (/未识别到可用教材内容/.test(message))
    return '模型没有提取到教材内容，请查看原页，封面或目录可跳过';
  if (/模型输出校验失败|JSON 无法解析|响应格式/.test(message))
    return '已收到响应，但教材 JSON 不完整或格式不符，可能已计费';
  return '解析未完成，请在设置中查看当日 API 用量，重试可能再次计费';
}
function pdfFailures(j) {
  const pages = j.active ? [...j.failed, j.active] : j.failed;
  return pages
    .slice(0, 5)
    .map(
      (n) =>
        'PDF 第 ' +
        n +
        ' 页（教材第 ' +
        (j.printed + n - j.start) +
        ' 页） · ' +
        (j.issues?.[n] ||
          (j.active === n
            ? '上次任务中断，请先核对用量'
            : '旧任务未记录原因，请核对当日 API 用量')),
    )
    .join('\n');
}
function pageSummary(j) {
  return (
    j.model +
    ' · 共 ' +
    j.pages.length +
    ' 页，已解析 ' +
    j.done +
    '，已跳过 ' +
    j.skipped +
    '，待处理 ' +
    j.todo.length +
    '，失败或中断 ' +
    (j.failed.length + (j.active ? 1 : 0)) +
    (j.reason && !j.reason.includes('页未确认') ? ' · ' + j.reason : '')
  );
}
async function pdfStatus() {
  if (pdfRunning) return;
  const id = $('pdfChoice').value;
  const j = id ? await get('syncLocal', pdfKey(id)) : null;
  if (id !== $('pdfChoice').value || pdfRunning) return;
  $('pdfStatus').textContent = j ? pageSummary(j) : '';
  $('pdfIssues').textContent = j ? pdfFailures(j) : '';
  $('resumePdf').hidden = !j?.todo.length;
  $('retryPdf').hidden = !(j?.failed.length || j?.active);
}
on('pdfChoice', pdfStatus, 'change');
async function jobListUI() {
  const list = [];
  const keys = await transact('syncLocal', 'readonly', (s) =>
    s('syncLocal').getAllKeys(),
  );
  for (const key of keys.filter((k) => k.startsWith('pdf-job:'))) {
    const j = await get('syncLocal', key);
    if (!j || !(j.todo.length || j.failed.length || j.active)) continue;
    const book = state.books.find((b) => b.id === j.courseId);
    if (!book) continue;
    list.push(
      action(book.name + ' · ' + pageSummary(j), async () => {
        check(!pdfRunning && !cloud.bookDirty, '请先暂停解析并保存教材编辑');
        view('books');
        $('bookId').value = j.courseId;
        await selectBook();
        $('pdfChoice').value = j.pdfId;
        await pdfStatus();
        $('pdfStatus').scrollIntoView({ block: 'center' });
      }),
    );
  }
  const daily = await get('syncLocal', 'pending-daily');
  if (daily) {
    const c = daily.config;
    const saved = state.lessons.filter(
      (l) => l.batch?.id === daily.batchId,
    ).length;
    list.push(
      action(
        '恢复练习设置 · ' +
          c.date +
          ' · 已保存 ' +
          saved +
          ' / ' +
          c.days * c.articles,
        async () => {
          check(!tasks.size, '请先结束当前任务');
          view('daily');
          fill('dailyForm', c);
          await restoreVoices(c);
          showPlan();
          notify('请核对配置，点击生成后选择继续。不会自动调用模型。');
        },
      ),
    );
  }
  list.push(
    action('课堂录音 · 重新选择原文件和模型', () => {
      view('classroom');
      $('recording').scrollIntoView({ block: 'center' });
    }),
  );
  $('jobList').replaceChildren(...list);
  if (!tasks.size)
    $('jobTitle').textContent =
      list.length > 1
        ? '任务中心 · ' + (list.length - 1) + ' 项待处理'
        : '任务中心';
}
function skippedPages(value) {
  const skip = new Set();
  for (const range of value
    .trim()
    .split(/[\s,，、]+/)
    .filter(Boolean)) {
    const m = range.match(/^(\d+)(?:[-–](\d+))?$/);
    check(m, '跳页格式请填写 1-4, 8, 21');
    const start = +m[1],
      end = +(m[2] || m[1]);
    check(start >= 1 && end >= start && end <= 9999, '跳页范围无效');
    for (let n = start; n <= end; n++) skip.add(n);
  }
  return skip;
}
function emptyPage(text) {
  if (text.trim()) return false;
  const c = $('canvas'),
    pixels = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
  for (let i = 0; i < pixels.length; i += 4)
    if (
      pixels[i + 3] &&
      Math.min(pixels[i], pixels[i + 1], pixels[i + 2]) < 247
    )
      return false;
  return true;
}
async function planPdf(pdfId, mode) {
  const courseId = course();
  const old = await get('syncLocal', pdfKey(pdfId));
  const doc = await pdfDocument();
  const { start, printed, count } =
    mode === 'new' ? values('pages') : { start: 1, printed: 1, count: 1 };
  const end = $('pdfMode').value === 'whole' ? doc.numPages : start + count - 1;
  let j;
  if (mode === 'new') {
    check(
      start <= end && end <= doc.numPages && end <= 9999,
      '请核对起止页，PDF 共 ' + doc.numPages + ' 页',
    );
    const skip = skippedPages($('pdfSkip').value);
    const pages = Array.from(
      { length: end - start + 1 },
      (_, i) => start + i,
    ).filter((n) => !skip.has(n));
    check(pages.length, '所选页已全部跳过');
    if (old && (old.todo.length || old.active || old.failed.length)) {
      check(
        confirm(
          '新计划将替代本文件的未完成任务。已保存内容不会删除，未确认结果的页面可能重复计费。确定新建？',
        ),
        '已取消',
      );
    }
    j = {
      id: pdfKey(pdfId),
      pdfId,
      courseId,
      pages,
      start,
      printed,
      model: settings.vision,
      done: 0,
      skipped: 0,
      todo: [...pages],
      failed: [],
    };
  } else {
    check(old && old.courseId === courseId, '请先选择原文件');
    j = old;
    if (j.active) {
      j.failed.push(j.active);
      j.active = null;
    }
  }
  const retry = mode === 'retry';
  const queue = retry ? j.failed : j.todo;
  const known = new Set(
    await transact('textbooks', 'readonly', (s) => s('textbooks').getAllKeys()),
  );
  const work = queue.filter((n) => !known.has(pdfId + ':' + n));
  j.skipped += queue.length - work.length;
  if (retry) j.failed = work;
  else j.todo = work;
  j.issues ??= {};
  if (!work.length) j.reason = '';
  if (!work.length) {
    await put('syncLocal', j);
    notify('无需重新解析，已有页面已跳过');
    return;
  }
  const { month, books } = totals(await allRecords('usage'), today());
  const cost = estimate(j.model, { input: 2500, output: 1000 });
  const unknown = [...month, ...books].filter((r) => r.cost == null).length;
  const total = sumCost(books) + sumCost(month);
  const price =
    cost == null
      ? '模型单价未知'
      : '预计约 ¥' +
        (work.length * cost).toFixed(2) +
        '（每页假设输入 2500、输出 1000 Token）';
  const warning =
    cost == null ||
    cost * work.length + sumCost(books) > settings.bookBudget ||
    cost * work.length + total > settings.budget;
  const mapping =
    'PDF 第 ' +
    j.start +
    ' 页对应教材第 ' +
    j.printed +
    ' 页，至 PDF 第 ' +
    j.pages.at(-1) +
    ' 页。';
  check(
    confirm(
      [
        mapping,
        j.model +
          ' · 将逐页发送图片与文字，共 ' +
          work.length +
          ' 页。' +
          price +
          '。',
        '若每页 10–30 秒，约 ' +
          Math.ceil(work.length / 6) +
          '–' +
          Math.ceil(work.length / 2) +
          ' 分钟。',
        '本月教材约 ¥' +
          sumCost(books).toFixed(2) +
          ' / ' +
          settings.bookBudget +
          '，合计约 ¥' +
          total.toFixed(2) +
          ' / ' +
          settings.budget +
          '，未知 ' +
          unknown +
          ' 次。',
        warning ? '费用未知或可能超出预算。' : '',
        retry ? '中断的请求可能已经计费，重试会再次收费。' : '',
        '仅能按已知用量暂停，实际以账单为准。确认继续？',
      ]
        .filter(Boolean)
        .join('\n'),
    ),
    '已取消',
  );
  j.reason = '';
  await put('syncLocal', j);
  return { j, work: [...work], retry };
}
async function pdfJob(mode, signal) {
  const pdfId = $('pdfChoice').value;
  check(pdfId && !pdfRunning, '请选择文件并等待当前任务完成');
  await navigator.locks.request(
    'studio-pdf',
    { ifAvailable: true },
    async (lock) => {
      check(lock, '已有标签页在解析教材');
      pdfRunning = true;
      pdfPause = false;
      const controls = [
        'pdf',
        'bookId',
        'pdfChoice',
        'pdfMode',
        'showPage',
        'parsePage',
        'saveBook',
        'resumePdf',
        'retryPdf',
        'pdfSkip',
      ]
        .map($)
        .concat([...$('pages').querySelectorAll('input')]);
      const enabled = controls.filter((c) => !c.disabled);
      enabled.forEach((c) => (c.disabled = true));
      let j;
      try {
        const plan = await planPdf(pdfId, mode);
        if (!plan) return;
        j = plan.j;
        $('pdfIssues').textContent = '';
        $('pausePdf').hidden = false;
        for (const n of plan.work) {
          if (pdfPause) {
            j.reason = '已暂停';
            break;
          }
          if (remainingTime() < 30000) {
            j.reason = '临近自动锁定，请解锁后继续';
            break;
          }
          signal.throwIfAborted();
          ensureUnlocked();
          check(
            $('pdfChoice').value === pdfId && course() === j.courseId,
            '教材已切换，解析暂停',
          );
          $('progress').textContent =
            '解析 PDF 第 ' +
            n +
            ' 页 · 已处理 ' +
            (j.done + j.skipped) +
            ' / ' +
            j.pages.length;
          $('pdfStatus').textContent = pageSummary(j);
          const existing = await get('textbooks', pdfId + ':' + n);
          const source = existing ? null : await renderPage(n);
          const queue = plan.retry ? j.failed : j.todo;
          if (existing || emptyPage(source.text)) {
            queue.shift();
            j.skipped++;
          } else {
            const usage = totals(await allRecords('usage'), today());
            if (
              sumCost(usage.books) >= settings.bookBudget ||
              sumCost(usage.month) + sumCost(usage.books) >= settings.budget
            ) {
              j.reason = '已达预算，暂停解析';
              break;
            }
            signal.throwIfAborted();
            queue.shift();
            j.active = n;
            await put('syncLocal', j);
            try {
              await extractPage(j, n, j.printed + n - j.start, source, signal);
              delete j.issues[n];
              j.done++;
            } catch (e) {
              j.failed.push(n);
              j.issues[n] = pdfFailure(e);
              throw Error('PDF 第 ' + n + ' 页 · ' + j.issues[n]);
            } finally {
              j.active = null;
            }
          }
          await put('syncLocal', j);
        }
        notify(j.reason || '本次解析结束，请核实知识点与页码');
      } finally {
        pdfRunning = false;
        enabled.forEach((c) => (c.disabled = false));
        $('pausePdf').hidden = true;
        if (localKeys) {
          if (j) {
            await put('syncLocal', j);
            await refresh();
            await renderUsage();
          }
          await pdfStatus();
        }
      }
    },
  );
}
for (const [id, mode] of [
  ['parsePage', 'new'],
  ['resumePdf', 'resume'],
  ['retryPdf', 'retry'],
])
  on(id, () => run((signal) => pdfJob(mode, signal)));
on('pausePdf', () => {
  pdfPause = true;
  notify('当前页处理完后暂停');
});
on('verifyPages', async () => {
  const selected = [
    ...$('bookList').querySelectorAll('input[data-page-id]:checked'),
  ].map((input) => input.dataset.pageId);
  check(selected.length, '请先展开「核对内容」，勾选已检查的条目');
  check(
    confirm(
      '确认已核对 ' +
        selected.length +
        ' 条原文和页码？核实后可用于生成，不改变学习进度。',
    ),
    '已取消',
  );
  await transact('textbooks', 'readwrite', (s) => {
    for (const id of selected) {
      const req = s('textbooks').get(id);
      req.onsuccess = () => {
        const b = req.result;
        check(
          b &&
            b.verificationStatus === 'pending' &&
            b.updatedAt === state.books.find((r) => r.id === id)?.updatedAt,
          '条目已变更，请刷新后重新核对',
        );
        s('textbooks').put(
          versioned(b, { ...b, verificationStatus: 'parent_confirmed' }),
        );
      };
    }
  });
  await refresh();
  notify('已核实 ' + selected.length + ' 条');
});
