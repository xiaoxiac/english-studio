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
// The PDF hash is stable, but the file, page, image and job keys include
// the course ID. Commit all changes in one encrypted database transaction.
async function transferPdfRecords(source, target, pdfId, pages) {
  const prefix = 'pdf:' + source + ':';
  check(
    pdfId.startsWith(prefix) && target && target !== source,
    '请选择另一册目标教材',
  );
  const nextPdf = 'pdf:' + target + ':' + pdfId.slice(prefix.length);
  await transact(['textbooks', 'files', 'syncLocal'], 'readwrite', (s) => {
    function read(table, id, apply) {
      const req = s(table).get(id);
      req.onsuccess = () => apply(req.result);
    }
    function move(table, oldId, newId, row) {
      read(table, newId, (existing) => {
        check(
          !existing,
          '目标教材已有相同页面或解析任务，已停止转移，请先核对两边内容',
        );
        s(table).put({ ...row, id: newId });
        if (table === 'files') removeBookFile(s, oldId);
        else s(table).delete(oldId);
      });
    }
    for (const courseId of [source, target])
      read('textbooks', courseId, (book) =>
        check(book && !book.courseId, '教材已变更，请刷新后重试'),
      );
    read('files', pdfId, (file) => {
      check(
        file?.blob && file.courseId === source,
        '请在原来上传 PDF 的设备上操作',
      );
      read('files', nextPdf, (existing) => {
        check(!existing || existing.courseId === target, '目标文件归属异常');
        if (!existing?.blob)
          s('files').put({ ...file, id: nextPdf, courseId: target });
        removeBookFile(s, pdfId);
      });
    });
    const all = s('textbooks').getAll();
    all.onsuccess = () => {
      const current = all.result.filter((b) => b.pdfId === pdfId);
      check(current.length === pages.length, '页面数量已变化，请重新确认');
      for (const row of current) {
        const id = nextPdf + ':' + row.pdfPage;
        check(
          row.courseId === source &&
            row.id === pdfId + ':' + row.pdfPage &&
            row.imageId === 'image:' + row.id,
          '页面关联异常，已停止转移',
        );
        const imageId = 'image:' + id;
        read('files', row.imageId, (image) => {
          check(image?.blob, '缺少本机页面图，请在原解析设备操作');
          move('files', row.imageId, imageId, image);
        });
        const relink = (b) => ({
          ...b,
          id,
          courseId: target,
          pdfId: nextPdf,
          imageId,
        });
        const updated = relink(row);
        if (row.history) updated.history = row.history.map(relink);
        move('textbooks', row.id, id, updated);
      }
    };
    read('syncLocal', pdfKey(pdfId), (job) => {
      if (job)
        move('syncLocal', job.id, pdfKey(nextPdf), {
          ...job,
          courseId: target,
          pdfId: nextPdf,
        });
    });
  });
  return nextPdf;
}
on('transferPdf', async () => {
  const source = course(),
    target = $('transferTarget').value,
    pdfId = $('pdfChoice').value;
  check(
    pdfId && target && target !== source,
    '请选择已保存的 PDF 和另一册目标教材',
  );
  check(!cloud.bookDirty, '请先保存教材和知识点编辑');
  check(!cloud.controller, '请等待同步完成后再转移');
  const pages = state.books.filter((b) => b.pdfId === pdfId);
  const label = (id) => $(id).selectedOptions[0].textContent;
  if (
    !confirm(
      '将「' +
        label('pdfChoice') +
        '」及 ' +
        pages.length +
        ' 页解析结果从「' +
        label('bookId') +
        '」转到「' +
        label('transferTarget') +
        '」？无需重新解析。',
    )
  )
    return;
  const status = $('transferStatus');
  status.textContent = '正在转移，请保持页面在前台…';
  const controls = [
    'bookId',
    'deletePdf',
    'newMaterial',
    'verifyPages',
    'verifyFilteredPages',
    'dedupePages',
    'transferTarget',
    'pdfChoice',
    'pdf',
    'pdfFolder',
    'pdfBatch',
    'saveBook',
    'saveMaterial',
    'parsePage',
    'resumePdf',
    'retryPdf',
  ]
    .map($)
    .filter((node) => !node.disabled);
  controls.forEach((node) => (node.disabled = true));
  try {
    const nextPdf = await navigator.locks.request(
      'studio-pdf',
      { ifAvailable: true },
      (lock) => {
        check(lock, '请先暂停本机正在进行的教材解析');
        return transferPdfRecords(source, target, pdfId, pages);
      },
    );
    await refresh();
    $('bookId').value = target;
    $('bookSearch').value = '';
    await selectBook();
    $('pdfPanel').open = true;
    $('pdfChoice').value = nextPdf;
    await pdfStatus();
    await jobListUI();
    status.textContent =
      '已转移 ' + pages.length + ' 页，当前已切换到目标教材。';
    notify(status.textContent);
  } catch (error) {
    status.textContent = safeMessage(error.message);
    throw error;
  } finally {
    controls.forEach((node) => (node.disabled = false));
  }
});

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
  if (j?.todo.length || j?.active || j?.failed.length)
    $('pdfPanel').open = true;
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
    const book = state.books.find((b) => b.id === j.courseId && !b.archived);
    if (!book) continue;
    list.push(
      action(book.name + ' · ' + pageSummary(j), async () => {
        check(!pdfRunning && !cloud.bookDirty, '请先暂停解析并保存教材编辑');
        view('books');
        $('bookId').value = j.courseId;
        await selectBook();
        $('pdfPanel').open = true;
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
          fill('dailyForm', { ...c, recentDays: c.recentDays || '7' });
          for (const item of $('dailyBookRanges').children) {
            const scope = c.bookRanges?.find(
              (range) => range.courseId === item.dataset.courseId,
            );
            const [chapter, pages] = item.querySelectorAll('input');
            chapter.value = scope?.chapter || '';
            pages.value = scope?.pages || '';
          }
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
function shouldRedo(job, n, page) {
  return job.redo?.[n] === (page.updatedAt || '');
}

async function withBookLock(work) {
  check(!pdfRunning && !cloud.controller, '请先暂停解析并等待同步完成');
  check(!cloud.bookDirty, '请先保存教材编辑');
  return navigator.locks.request(
    'studio-pdf',
    { ifAvailable: true },
    async (lock) => {
      check(lock, '其他页面正在处理教材，请稍后重试');
      const enabled = [
        'bookId',
        'saveBook',
        'pdfChoice',
        'pdf',
        'pdfFolder',
        'pdfBatch',
        'transferPdf',
        'deletePdf',
        'showPage',
        'parsePage',
        'resumePdf',
        'retryPdf',
        'newMaterial',
        'verifyPages',
        'verifyFilteredPages',
        'dedupePages',
      ]
        .map($)
        .filter((node) => !node.disabled);
      enabled.forEach((node) => (node.disabled = true));
      pdfRunning = true;
      try {
        return await work();
      } finally {
        pdfRunning = false;
        enabled.forEach((node) => (node.disabled = false));
        await pdfStatus();
      }
    },
  );
}
async function redoOnePage(row) {
  check(!tasks.size, '请先等待其他任务完成');
  check(
    confirm(
      '重新解析 PDF 第 ' +
        row.pdfPage +
        ' 页（教材第 ' +
        row.page +
        ' 页）？将再次计费。成功后替换原文及人工编辑并标为待核实，失败保留原记录。',
    ),
    '已取消',
  );
  await withBookLock(async () => {
    $('pdfChoice').value = row.pdfId;
    check($('pdfChoice').value, '请先在当前教材导入原 PDF');
    await run(async (signal) => {
      $('progress').textContent = '正在重新解析 PDF 第 ' + row.pdfPage + ' 页';
      const source = await renderPage(row.pdfPage);
      check(!emptyPage(source.text), '该页为空，已保留原记录');
      await extractPage(
        { ...row, model: settings.vision },
        row.pdfPage,
        row.page,
        source,
        signal,
        row,
      );
    });
    await refresh();
    await renderUsage();
  });
  locateMaterial(row.id);
  notify('本页已重新解析，请核对内容');
}
async function deleteMaterial(single) {
  const pdfId = single ? single.pdfId : $('pdfChoice').value;
  const courseId = course();
  check(single || pdfId, '请先选择文件');
  const pages = single
    ? [single]
    : state.books.filter((b) => b.pdfId === pdfId);
  const description = single
    ? '删除「' +
      single.name +
      '」' +
      (single.page ? '第 ' + single.page + ' 页' : '') +
      '的知识点、编辑历史和页面图？保留原 PDF。'
    : '删除「' +
      $('pdfChoice').selectedOptions[0].textContent +
      '」、关联的 ' +
      pages.length +
      ' 页内容、页面图和本机任务？';
  if (
    !confirm(description + ' 启用同步后删除会传播到其他设备。此操作无法撤销。')
  )
    return;
  await withBookLock(async () => {
    await transact(['textbooks', 'files', 'syncLocal'], 'readwrite', (s) => {
      const request = s('textbooks').getAll();
      request.onsuccess = () => {
        const current = request.result.filter((b) =>
          single ? b.id === single.id : b.pdfId === pdfId,
        );
        const expected = new Map(pages.map((b) => [b.id, JSON.stringify(b)]));
        check(
          current.length === pages.length &&
            current.every(
              (b) =>
                b.courseId === courseId &&
                expected.get(b.id) === JSON.stringify(b),
            ),
          '内容已变化，请刷新后确认',
        );
        for (const b of current) {
          s('textbooks').delete(b.id);
          if (b.imageId === 'image:' + b.id) removeBookFile(s, b.imageId);
        }
      };
      if (!single) {
        check(pdfId.startsWith('pdf:' + courseId + ':'), '请核对文件所属教材');
        removeBookFile(s, pdfId);
        s('syncLocal').delete(pdfKey(pdfId));
      } else if (pdfId) {
        const task = s('syncLocal').get(pdfKey(pdfId));
        task.onsuccess = () => {
          const j = task.result,
            n = single.pdfPage;
          if (!j?.pages.includes(n)) return;
          if (!j.todo.length && !j.failed.length && !j.active) {
            s('syncLocal').delete(j.id);
            return;
          }
          j.todo = j.todo.filter((page) => page !== n);
          j.failed = j.failed.filter((page) => page !== n);
          if (j.active === n) j.active = null;
          if (j.redo) delete j.redo[n];
          j.reason = '已删除第 ' + n + ' 页，完成数包含历史处理记录';
          s('syncLocal').put(j);
        };
      }
    });
    await refresh();
    if (!single) {
      if (documentFile?.id === pdfId) {
        await documentFile.doc.destroy();
        documentFile = null;
      }
      await selectBook();
    }
  });
  await jobListUI();
  notify(single ? '已删除本条知识点' : '已删除所选 PDF 和关联页面');
}
on('deletePdf', () => deleteMaterial());

async function planPdf(pdfId, mode) {
  const courseId = course();
  const old = await get('syncLocal', pdfKey(pdfId));
  const doc = await pdfDocument();
  const auto = mode === 'new' && $('pdfMode').value === 'auto';
  const { start, printed, count } =
    mode === 'new' && !auto
      ? values('pages')
      : { start: 1, printed: 1, count: 1 };
  const end =
    auto || $('pdfMode').value === 'whole' ? doc.numPages : start + count - 1;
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
      ...(auto
        ? {
            booklet:
              documentFile?.name ||
              $('pdfChoice').selectedOptions[0]?.textContent,
          }
        : {}),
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
  const materials = await allRecords('textbooks');
  const known = new Map(
    materials.filter((b) => b.pdfId === pdfId).map((b) => [b.pdfPage, b]),
  );
  const mergedIds = new Set(
    materials
      .filter((b) => b.courseId === courseId)
      .flatMap((b) => b.mergedPdfPageIds || []),
  );
  if (mode === 'new' && $('redoPages').checked) {
    j.redo = {};
    for (const n of queue) {
      const page = known.get(n);
      if (page) j.redo[n] = page.updatedAt || '';
    }
  }
  const work = queue.filter((n) =>
    known.has(n)
      ? shouldRedo(j, n, known.get(n))
      : !mergedIds.has(pdfId + ':' + n),
  );
  const replacements = work.filter((n) => known.has(n)).length;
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
  const mapping = j.booklet
    ? '按小册子 PDF 第 1 页起顺序编号，至第 ' + j.pages.at(-1) + ' 页。'
    : 'PDF 第 ' +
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
        replacements
          ? '将重新解析 ' +
            replacements +
            ' 个已有页面，使用本次页码映射。成功后用新内容替换原文与人工编辑，并重新标为待核实。失败保留原内容。'
          : '',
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
        'pdfFolder',
        'pdfBatch',
        'bookId',
        'pdfChoice',
        'transferPdf',
        'deletePdf',
        'redoPages',
        'verifyPages',
        'verifyFilteredPages',
        'dedupePages',
        'newMaterial',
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
        $('redoPages').checked = false;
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
          const skip = existing && !shouldRedo(j, n, existing);
          const source = skip ? null : await renderPage(n);
          const queue = plan.retry ? j.failed : j.todo;
          if (skip || emptyPage(source.text)) {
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
              await extractPage(
                j,
                n,
                j.printed + n - j.start,
                source,
                signal,
                existing,
              );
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
async function verifyMaterialPages(filtered) {
  check(!pdfRunning, '请先暂停教材解析');
  const courseId = course();
  const selector = 'input[data-page-id]' + (filtered ? '' : ':checked');
  const visible = new Set(
    [...$('bookList').querySelectorAll(selector)].map(
      ({ dataset }) => dataset.pageId,
    ),
  );
  const selected = state.books.filter(
    (row) =>
      visible.has(row.id) &&
      row.courseId === courseId &&
      row.verificationStatus === 'pending',
  );
  check(selected.length, '当前没有可核实的条目');
  const title = $('bookId').selectedOptions[0].textContent;
  const search = $('bookSearch').value.trim();
  const scope = filtered
    ? search
      ? '当前搜索匹配的待核实条目'
      : '当前教材的全部待核实条目'
    : '已勾选的条目';
  if (
    !confirm(
      '将「' +
        title +
        '」中' +
        scope +
        '共 ' +
        selected.length +
        ' 条标为已核实？此操作只更新核实状态。',
    )
  )
    return;
  await transact('textbooks', 'readwrite', (s) => {
    for (const original of selected) {
      const req = s('textbooks').get(original.id);
      req.onsuccess = () => {
        const row = req.result;
        check(
          row?.verificationStatus === 'pending' &&
            row.courseId === courseId &&
            JSON.stringify(row) === JSON.stringify(original),
          '教材条目已变更，请刷新列表后重试',
        );
        s('textbooks').put(
          versioned(row, { ...row, verificationStatus: 'parent_confirmed' }),
        );
      };
    }
  });
  await refresh();
  notify('已核实 ' + selected.length + ' 条');
}
on('verifyPages', () => verifyMaterialPages(false));
on('verifyFilteredPages', () => verifyMaterialPages(true));

// Partial scans and complete books use separate PDF IDs, but may contain
// matching printed pages. Require confirmation before merging their records.
function duplicateMaterialGroups(books, courseId) {
  const rows = books.filter((row) => row.courseId === courseId);
  const signatures = new Map();
  const byPage = new Map();
  function add(groups, key, row) {
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }
  for (const row of rows) {
    const page = printedPage(row.page);
    if (page && !row.booklet) add(byPage, page, row);
    // Prefer the text embedded in a PDF. For scanned or manually imported
    // pages fall back to the extracted lesson text.
    for (const field of ['extractedText', 'text']) {
      const signature = String(row[field] || '')
        .normalize('NFKC')
        .toLowerCase()
        .replace(/[\p{P}\s]+/gu, '');
      if (signature.length >= 28) add(signatures, field + ':' + signature, row);
    }
  }
  const grouped = new Set();
  const groups = [];
  function addGroup(items, matched) {
    const pages = [
      ...new Set(items.map((row) => printedPage(row.page)).filter(Boolean)),
    ].sort((a, b) => a - b);
    const rank = (row) =>
      8 * Number(!!row.history?.length || row.pinned || row.includeImage) +
      4 * Number(!!row.date || !!row.studyStatus) +
      2 * Number(row.verificationStatus === 'parent_confirmed');
    items.sort(
      (a, b) =>
        rank(b) - rank(a) || recentFirst(a, b) || a.id.localeCompare(b.id),
    );
    for (const row of items) grouped.add(row.id);
    groups.push({ pages, items, matched: matched && pages.length <= 1 });
  }
  // Organize exact-text matches before falling back to printed page numbers
  // so an incorrect page offset doesn't obscure a matching original.
  for (const candidates of signatures.values()) {
    const items = candidates.filter((row) => !grouped.has(row.id));
    if (items.length > 1) addGroup(items, true);
  }
  for (const candidates of byPage.values()) {
    const items = candidates.filter((row) => !grouped.has(row.id) && row.pdfId);
    if (new Set(items.map((row) => row.pdfId)).size > 1) addGroup(items, false);
  }
  return groups.sort(
    (a, b) => (a.pages[0] || Infinity) - (b.pages[0] || Infinity),
  );
}
let dedupeReview;
function updateDedupeCount() {
  const groups = dedupeReview?.groups || [];
  const count = groups.reduce(
    (total, group) =>
      total + (group.checkbox.checked ? group.items.length - 1 : 0),
    0,
  );
  $('applyDedupe').disabled = !count || !$('dedupeApproval').checked;
  $('applyDedupe').textContent = count
    ? '合并并移除 ' + count + ' 条重复记录'
    : '确认去重';
}
on('dedupeGroups', updateDedupeCount, 'change');
on('dedupeApproval', updateDedupeCount, 'change');
on('selectDedupeGroups', () => {
  for (const group of dedupeReview.groups) group.checkbox.checked = true;
  updateDedupeCount();
});
on('closeDedupe', () => $('dedupeDialog').close());
on('dedupePages', async () => {
  $('dedupeDialog').showModal();
  $('dedupeGroups').replaceChildren();
  $('dedupeSummary').textContent = '正在扫描当前教材…';
  $('dedupeError').textContent = '';
  $('dedupeApproval').checked = false;
  $('dedupeControls').hidden = true;
  $('dedupeGroupActions').hidden = true;
  $('applyDedupe').disabled = true;
  dedupeReview = null;
  try {
    check(!pdfRunning, '请先暂停教材解析');
    check(!cloud.bookDirty, '请先保存教材编辑');
    const courseId = course();
    const book = $('bookId').selectedOptions[0].textContent;
    const books = await allRecords('textbooks');
    const groups = duplicateMaterialGroups(books, courseId);
    if (!groups.length) {
      const count = books.filter((row) => row.courseId === courseId).length;
      $('dedupeSummary').textContent =
        book +
        ' · 已扫描 ' +
        count +
        ' 条。未找到文字一致或来自不同 PDF 的同印刷页码条目。若页面明显重复，请检查两条记录的页码是否一致。';
      return;
    }
    if (!$('dedupeDialog').open) return;
    $('dedupeControls').hidden = false;
    $('dedupeGroupActions').hidden = false;
    const filenames = new Map(
      [...$('pdfChoice').options].map((option) => [
        option.value,
        option.textContent,
      ]),
    );
    const display = (row) =>
      (row.pdfId
        ? (filenames.get(row.pdfId) || 'PDF ' + row.pdfId.slice(-8)) +
          ' · 文件第 ' +
          row.pdfPage +
          ' 页'
        : '无 PDF 来源') +
      ' · 教材页码 ' +
      (row.page || '未填') +
      (row.verificationStatus === 'parent_confirmed' ? ' · 已核实' : '') +
      (row.date ? ' · 已学 ' + row.date : '') +
      (row.history?.length ? ' · 有历史版本' : '');
    dedupeReview = { courseId, book, groups };
    $('dedupeSummary').textContent =
      book + ' · 找到 ' + groups.length + ' 组疑似重复记录';
    $('dedupeGroups').replaceChildren(
      ...groups.map((group) => {
        const checkbox = el('input');
        checkbox.type = 'checkbox';
        checkbox.checked = group.matched;
        const label = el(
          'label',
          (group.pages.length
            ? '教材页 ' + group.pages.join(' / ')
            : '未标注教材页码') +
            ' · ' +
            group.items.length +
            ' 份' +
            (group.matched ? '' : ' · 请核对内容'),
        );
        label.prepend(checkbox);
        const keeper = el('select');
        options(
          keeper,
          Object.fromEntries(group.items.map((row) => [row.id, display(row)])),
        );
        const choose = el('label', '保留为当前版本');
        choose.append(keeper);
        const details = el('details');
        details.append(el('summary', '对比来源与内容'));
        for (const row of group.items) {
          details.append(
            el('p', display(row)),
            el(
              'pre',
              [row.name, row.text, row.vocabulary, row.grammar, row.patterns]
                .filter(Boolean)
                .join('\n'),
            ),
          );
        }
        const box = el('section', null, 'dedupeGroup');
        box.append(label, choose, details);
        Object.assign(group, { checkbox, keeper });
        return box;
      }),
    );
    updateDedupeCount();
  } catch (error) {
    $('dedupeSummary').textContent = '扫描未完成';
    $('dedupeError').textContent = safeMessage(error.message);
  }
});
on('applyDedupe', async () => {
  const review = dedupeReview;
  check(review?.courseId === course(), '所选教材已改变，请重新扫描');
  const groups = review.groups
    .filter((group) => group.checkbox.checked)
    .map((group) => ({
      items: group.items,
      keep: group.items.find((row) => row.id === group.keeper.value),
    }));
  const count = groups.reduce(
    (total, group) => total + group.items.length - 1,
    0,
  );
  if (!count || !$('dedupeApproval').checked) return;
  $('dedupeError').textContent = '';
  try {
    await withBookLock(async () => {
      await transact(['textbooks', 'files', 'syncLocal'], 'readwrite', (s) => {
        for (const { items, keep } of groups) {
          for (const original of items) {
            const request = s('textbooks').get(original.id);
            request.onsuccess = () =>
              check(
                JSON.stringify(request.result) === JSON.stringify(original),
                '有页面已改动，请重新扫描后确认',
              );
          }
          const removed = items.filter((row) => row.id !== keep.id);
          const history = [...(keep.history || [])];
          const mergedIds = new Set(keep.mergedPdfPageIds || []);
          for (const row of removed) {
            const {
              history: previous = [],
              mergedPdfPageIds = [],
              ...snapshot
            } = row;
            history.push(...previous, snapshot);
            if (row.pdfId) mergedIds.add(row.id);
            for (const id of mergedPdfPageIds) mergedIds.add(id);
            s('textbooks').delete(row.id);
            if (row.imageId === 'image:' + row.id)
              removeBookFile(s, row.imageId);
          }
          mergedIds.delete(keep.id);
          s('textbooks').put({
            ...keep,
            history,
            mergedPdfPageIds: [...mergedIds],
            updatedAt: now(),
          });
        }
      });
      $('dedupeDialog').close();
      dedupeReview = null;
      await refresh();
    });
    notify(
      '已合并 ' + groups.length + ' 组教材页，移除了 ' + count + ' 条重复记录',
    );
  } catch (error) {
    $('dedupeError').textContent = safeMessage(error.message);
  }
});
