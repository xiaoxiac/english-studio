'use strict';
let materialId = null,
  documentFile = null;
const dataURL = (blob) =>
  new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error);
    reader.onload = () => resolve(reader.result);
    reader.readAsDataURL(blob);
  });
async function digest(buffer) {
  const bytes = await crypto.subtle.digest('SHA-256', buffer);
  return Array.from(new Uint8Array(bytes), (b) =>
    b.toString(16).padStart(2, '0'),
  ).join('');
}
const hashText = (s) => digest(new TextEncoder().encode(s));
function setupClassroom() {
  form('bookForm', {
    name: '教材名称',
    edition: '版本 / 分册',
    level: '级别',
    progress: '当前进度（包含跳页说明）',
    notes: ['历史资料及书目', 'area'],
    supplement: ['仅作补充资源', 'checkbox'],
  });
  form('material', {
    name: '标题或篇名',
    unit: 'Unit',
    lesson: 'Lesson',
    page: '教材页码',
    date: ['学习日期', 'date', today()],
    text: ['原文或对话', 'area'],
    vocabulary: '词汇',
    grammar: '语法',
    patterns: '核心句型',
    goals: '听说读目标',
    source: '内容来源',
    verificationStatus: [
      '核实状态',
      { parent_confirmed: '已核实', pending: '待核实' },
    ],
    pinned: ['始终用于该教材的生成', 'checkbox'],
    includeImage: ['附带 PDF 页图片（API）', 'checkbox'],
  });
  form('pages', {
    start: ['PDF 起始页（从 1 开始）', 'number', 1],
    printed: ['对应教材页', 'number', 1],
    count: ['连续页数', 'number', 1, 10],
  });
  form('classForm', {
    date: ['课堂日期', 'date', today()],
    courseId: ['教材', {}],
    page: '页码或 Lesson',
    teacher: '老师',
    content: ['课堂内容', 'area'],
    performance: '孩子表现',
    weak: '薄弱点',
    review: '复习与预习',
    notes: ['补充说明与分析重点', 'area'],
  });
  form('audioOptions', {
    model: ['录音模型', {}],
    compare: ['对比两种 Omni（额外付费）', 'checkbox'],
    retain: ['保留原录音到本地及完整备份', 'checkbox'],
    short: ['短段上传（每段最多 72 秒，请求次数和费用可能增加）', 'checkbox'],
    compat: ['兼容模式（分段解码失败时使用）', 'checkbox'],
    consent: ['已取得录音及上传授权', 'checkbox'],
  });
  audioModels();
}
function audioModels() {
  options(
    $('audioOptions-model'),
    Object.fromEntries(
      [settings.omni, settings.alternative].map((v) => [v, v]),
    ),
  );
}
function clearMaterial() {
  materialId = null;
  fill('material', {
    date: today(),
    verificationStatus: 'parent_confirmed',
    source: '家长录入',
  });
}
async function selectBook() {
  const id = $('bookId').value;
  fill('bookForm', state.books.find((v) => v.id === id) || {});
  clearMaterial();
  renderMaterials();
  const files = await transact('files', 'readonly', (s) =>
    s('files').getAllKeys(),
  );
  const choices = {};
  for (const k of files.filter((v) => v.startsWith('pdf:' + id + ':')))
    choices[k] = (await get('files', k)).name;
  options($('pdfChoice'), choices);
  $('canvas').hidden = true;
  $('extracted').textContent = '';
}
on('bookId', selectBook, 'change');
on('saveBook', async () => {
  const id = $('bookId').value || uid(),
    book = values('bookForm');
  check(book.name, '请填写教材名称');
  const old = await get('textbooks', id);
  if (old?.courseId) throw Error('教材 ID 冲突');
  if (old && old.edition !== book.edition)
    check(
      confirm(
        '更改版本会影响本教材已有条目。不同版本请新建教材。确定为同一版本的纠错？',
      ),
      '未修改',
    );
  const row = versioned(old, {
    ...old,
    ...book,
    id,
    updatedAt: now(),
    source: 'parent',
    verificationStatus: 'parent_confirmed',
  });
  await transact(['textbooks', 'learningEvents'], 'readwrite', (s) => {
    s('textbooks').put(row);
    if (book.progress !== old?.progress)
      s('learningEvents').put(
        eventRecord('textbook_progress', book.name + ' ' + book.progress, {
          courseId: id,
        }),
      );
  });
  await refresh();
  $('bookId').value = id;
  await selectBook();
  cloud.bookDirty = false;
  notify('已保存教材');
});
function course() {
  const id = $('bookId').value;
  check(id, '请先选择或保存教材');
  return id;
}
on('newMaterial', clearMaterial);
on('saveMaterial', async () => {
  const courseId = course(),
    v = values('material');
  check(
    v.name || v.text || v.vocabulary || v.grammar || v.patterns,
    '请填写教材内容',
  );
  const old = state.books.find((b) => b.id === materialId);
  check(!v.includeImage || old?.imageId, '仅 PDF 解析页可附图');
  await put(
    'textbooks',
    versioned(old, {
      ...old,
      ...v,
      id: materialId || uid(),
      name: v.name || '教材摘录',
      updatedAt: now(),
      courseId,
    }),
  );
  clearMaterial();
  await refresh();
  cloud.bookDirty = false;
  notify('知识点已保存');
});
function editMaterial(b) {
  materialId = b.id;
  fill('material', b);
  $('material').scrollIntoView();
}
function renderMaterials() {
  const id = $('bookId').value;
  const items = state.books
    .filter(
      (b) =>
        b.courseId === id &&
        [b.name, b.unit, b.lesson, b.page, b.vocabulary, b.text]
          .join(' ')
          .toLowerCase()
          .includes($('bookSearch').value.toLowerCase()),
    )
    .sort(recentFirst);
  $('bookList').replaceChildren(
    ...items.map((b) => {
      const d = el('div', null, 'question');
      d.append(
        el(
          'p',
          [b.name, b.unit, b.lesson, b.page, verification[b.verificationStatus]]
            .filter(Boolean)
            .join(' · '),
        ),
        action('查看 / 编辑', () => editMaterial(b)),
      );
      if (b.pdfId)
        d.append(
          action('原始页面', async () => {
            $('pdfChoice').value = b.pdfId;
            await renderPage(b.pdfPage);
            $('canvas').scrollIntoView();
          }),
        );
      return d;
    }),
  );
}
on('bookSearch', renderMaterials, 'input');
on(
  'pdf',
  async () => {
    const courseId = course(),
      file = $('pdf').files[0];
    if (!file) return;
    const id =
      'pdf:' + courseId + ':' + (await digest(await file.arrayBuffer()));
    await put('files', { id, courseId, name: file.name, blob: file });
    await selectBook();
    $('pdfChoice').value = id;
    notify('已保存 PDF，请选择页面');
  },
  'change',
);
async function renderPage(n) {
  const id = $('pdfChoice').value;
  check(id && n, '请选择 PDF 和页码');
  if (documentFile?.id !== id) {
    const f = await localAttachment('files', id);
    check(f?.blob, '文件缺失，请导入 PDF 或完整备份');
    const pdfjs = await import('./vendor/pdf.min.mjs');
    pdfjs.GlobalWorkerOptions.workerSrc = new URL(
      './vendor/pdf.worker.min.mjs',
      location.href,
    ).href;
    await documentFile?.doc.destroy();
    const doc = await pdfjs.getDocument({
      data: await f.blob.arrayBuffer(),
      isEvalSupported: false,
    }).promise;
    documentFile = { id, doc };
  }
  const page = await documentFile.doc.getPage(n);
  const viewport = page.getViewport({
    scale: Math.min(2, 1600 / Math.max(page.view[2], page.view[3])),
  });
  const canvas = $('canvas');
  canvas.width = viewport.width;
  canvas.height = viewport.height;
  canvas.hidden = false;
  await page.render({ canvasContext: canvas.getContext('2d'), viewport })
    .promise;
  const text = (await page.getTextContent()).items
    .map((i) => i.str + (i.hasEOL ? '\n' : ' '))
    .join('');
  $('extracted').textContent = text;
  return {
    text,
    image: await new Promise((resolve) =>
      canvas.toBlob(resolve, 'image/jpeg', 0.9),
    ),
  };
}
on('showPage', () => renderPage(values('pages').start));
on('parsePage', () =>
  run(async (signal) => {
    const courseId = course(),
      pdfId = $('pdfChoice').value,
      { start, count, printed } = values('pages');
    check(pdfId && start && printed && count, '请选择文件和页码');
    check(
      confirm(
        '所选 ' +
          count +
          ' 页将逐页解析并单独计费。已解析的页面会跳过。是否继续？',
      ),
      '已取消',
    );
    for (let i = 0; i < count; i++) {
      signal.throwIfAborted();
      check($('pdfChoice').value === pdfId, '已切换教材，解析停止');
      const pdfPage = start + i,
        id = pdfId + ':' + pdfPage,
        imageId = 'image:' + id;
      $('progress').textContent = '解析 PDF ' + (i + 1) + ' / ' + count;
      if (await get('textbooks', id)) continue;
      const { text, image } = await renderPage(pdfPage);
      const { value } = await provider.chat({
        task: '教材解析',
        model: settings.vision,
        signal,
        media: [
          { type: 'image_url', image_url: { url: await dataURL(image) } },
        ],
        prompt:
          '根据教材页和抽取文字忠实提取完整原文、词汇、语法、句型、目标。不可编造，未知用空字符串。返回 JSON 字符串字段 name,unit,lesson,text,vocabulary,grammar,patterns,goals。\n' +
          text,
        validate: (v) => {
          const fields = {};
          for (const k of [
            'name',
            'unit',
            'lesson',
            'text',
            'vocabulary',
            'grammar',
            'patterns',
            'goals',
          ]) {
            check(typeof v[k] === 'string', '缺少字段 ' + k);
            fields[k] = v[k];
          }
          return fields;
        },
      });
      const row = {
        ...value,
        id,
        courseId,
        pdfId,
        pdfPage,
        imageId,
        page: String(printed + i),
        name: value.name || 'PDF ' + pdfPage,
        source: 'PDF · AI 提取',
        extractedText: text,
        updatedAt: now(),
        verificationStatus: 'pending',
      };
      await transact(['files', 'textbooks'], 'readwrite', (s) => {
        s('files').put({ id: imageId, blob: image });
        s('textbooks').put(row);
      });
      await refresh();
    }
    notify('已完成，请在知识点列表核对原文和页码');
  }),
);
const classLabels = {
  page: '页码',
  teacher: '老师',
  content: '课堂内容',
  performance: '表现',
  weak: '薄弱点',
  review: '复习和预习',
  notes: '补充',
};
function classNotes(data) {
  return Object.entries(classLabels)
    .filter(([k]) => data[k])
    .map(([k, v]) => v + ' · ' + data[k])
    .join('\n');
}
on('manualClass', async () => {
  const v = values('classForm');
  const content = classNotes(v);
  check(content || v.courseId, '请填写课堂内容或教材');
  await put(
    'learningEvents',
    eventRecord('classroom_analysis', content || '仅记录教材', {
      eventDate: v.date,
      courseId: v.courseId,
      source: 'parent_report',
      tags: terms(v.weak),
    }),
  );
  await refresh();
  notify('课堂记录已保存');
});
function wavChunk(buffer, start, end) {
  const samples = Math.floor((end - start) * 16000),
    bytes = new ArrayBuffer(44 + samples * 2),
    view = new DataView(bytes);
  function write(offset, text) {
    for (let i = 0; i < text.length; i++)
      view.setUint8(offset + i, text.charCodeAt(i));
  }
  write(0, 'RIFF');
  view.setUint32(4, bytes.byteLength - 8, true);
  write(8, 'WAVEfmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, 16000, true);
  view.setUint32(28, 32000, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  write(36, 'data');
  view.setUint32(40, samples * 2, true);
  const channels = Array.from({ length: buffer.numberOfChannels }, (_, i) =>
    buffer.getChannelData(i),
  );
  for (let i = 0; i < samples; i++) {
    let sample = 0;
    for (const ch of channels) sample += ch[Math.round(start * 16000) + i] || 0;
    view.setInt16(
      44 + i * 2,
      Math.max(-1, Math.min(1, sample / channels.length)) * 32767,
      true,
    );
  }
  return new Blob([bytes], { type: 'audio/wav' });
}
// Keep the original 210 s boundaries as cache keys. In short mode only
// decode requested subranges, with the same three-second overlap.
function wavParts(duration, read) {
  const parts = [];
  for (let start = 0; start < duration; start += 207) {
    const end = Math.min(duration, start + 210);
    parts.push({
      start,
      end,
      format: 'wav',
      get: () => read(start, end),
      read,
    });
    if (end === duration) break;
  }
  return parts;
}
async function audioParts(file, bytes, short = false) {
  const format = file.name.split('.').pop().toLowerCase();
  const decoder = new OfflineAudioContext(1, 1, 16000);
  const audio = await decoder.decodeAudioData(bytes);
  if (
    (!short || (audio.duration <= 72 && file.size <= 2304044)) &&
    ['wav', 'mp3', 'aac'].includes(format) &&
    file.size < 7200000 &&
    audio.duration <= 10800
  )
    return [{ get: () => file, start: 0, end: audio.duration, format }];
  return wavParts(audio.duration, (start, end) => wavChunk(audio, start, end));
}
const reportFields = [
  '课堂概要',
  '实际词汇',
  '语法和句型',
  '老师问题',
  '孩子回答',
  '独立回答与提示',
  '词义理解',
  '语法使用',
  '主动表达',
  '发音证据',
  '纠错引导',
  '有效互动与效率',
  '复习',
  '预习',
  '未来训练',
  '推测',
  '未知与原因',
  '录音时间证据',
];
const evidenceRules =
  '以实际录音证据为准，观察与推测分开。不得虚构说话人、原话、时间、发音问题或教材。无法确认写未知并说明原因，提示后答对不算掌握。';
function analysisId(hash, model, part) {
  return [hash, model, part.start, part.end].join(':');
}
async function shortPlan(hash, model, parts, signal) {
  const plan = [];
  for (const part of parts) {
    signal.throwIfAborted();
    if (
      part.end - part.start <= 72 ||
      !part.read ||
      (await get('analysis', analysisId(hash, model, part)))
    ) {
      plan.push(part);
      continue;
    }
    for (let start = part.start; start < part.end; start += 69) {
      const end = Math.min(start + 72, part.end);
      plan.push({
        start,
        end,
        format: 'wav',
        get: () => part.read(start, end),
      });
      if (end === part.end) break;
    }
  }
  return plan;
}
async function analyzePart(hash, model, part, signal) {
  const id = analysisId(hash, model, part);
  const cached = await get('analysis', id);
  if (cached) return cached;
  const duration = part.end - part.start;
  let data;
  try {
    const blob = await part.get();
    signal.throwIfAborted();
    data = (await dataURL(blob)).split(',')[1];
  } catch (error) {
    signal.throwIfAborted();
    if (error.name === 'AbortError') throw error;
    throw Error(
      '本机读取或解码失败，本段尚未上传。请确认文件已下载到本机，或勾选兼容模式',
    );
  }
  const { value } = await provider.chat({
    task: '转写与录音分析',
    model,
    signal,
    seconds: duration,
    media: [
      {
        type: 'input_audio',
        input_audio: { data: 'data:;base64,' + data, format: part.format },
      },
    ],
    prompt:
      evidenceRules +
      '请分角色逐句转写本段课堂原话并分析。只用本段相对秒数，范围 0 到 ' +
      duration.toFixed(3) +
      '。seconds 只能是数字或 null，不确定时用 null。role 填老师、学生或未知。无可辨语音时 transcript 用空数组并在 observation 说明原因。' +
      '观察和推测分别写成简短字符串，不要按项目拆成字段。关注 ' +
      reportFields.join('、') +
      '。只输出一个 JSON 对象，严格使用以下键名 {"transcript":[{"role":"未知","seconds":null,"text":"原话"}],"observation":"有时间证据的课堂事实","inference":"推测和不确定性"}',
    validate: (v) => normalizeRecordingPart(v, duration),
  });
  const row = {
    id,
    model,
    start: part.start,
    end: part.end,
    transcript: value.transcript.map((t) => ({
      role: t.role,
      text: t.text,
      seconds: t.seconds == null ? null : t.seconds + part.start,
    })),
    observation: value.observation,
    inference: value.inference,
  };
  await put('analysis', row);
  return row;
}
async function analyzeParts(hash, model, parts, signal, short = false) {
  if (short) parts = await shortPlan(hash, model, parts, signal);
  const results = [];
  for (const [i, part] of parts.entries()) {
    signal.throwIfAborted();
    const position = model + ' · 第 ' + (i + 1) + ' / ' + parts.length + ' 段';
    $('progress').textContent = position;
    $('recordStatus').textContent =
      position + ' · 已完成 ' + results.length + ' 段';
    try {
      results.push(await analyzePart(hash, model, part, signal));
    } catch (error) {
      const reason =
        error.name === 'AbortError' ? '已取消' : safeMessage(error.message);
      $('recordStatus').textContent =
        position +
        ' · ' +
        reason +
        '。已完成 ' +
        results.length +
        ' 段。使用相同文件、模型和分段设置重试会跳过已保存的分段。';
      throw error;
    }
  }
  return results;
}
function dedup(parts) {
  const result = [];
  for (const p of parts)
    for (const t of p.transcript) {
      if (
        t.seconds !== null &&
        t.seconds < p.start + 4 &&
        result
          .slice(-10)
          .some(
            (old) =>
              old.seconds !== null &&
              Math.abs(old.seconds - t.seconds) < 4 &&
              old.text === t.text,
          )
      )
        continue;
      result.push({ ...t, segment: p.start });
    }
  return result;
}
on('probeRecording', async () => {
  const status = $('recordProbeStatus');
  status.textContent = '正在检测百炼连接…';
  try {
    status.textContent = await checkChatConnection(
      $('audioOptions-model').value,
    );
  } catch (error) {
    status.textContent = safeMessage(error.message);
  }
});
on('analyze', () =>
  run(async (signal) => {
    const file = $('recording').files[0],
      opts = values('audioOptions'),
      v = values('classForm');
    check(file && opts.consent, '请选择录音并确认授权');
    $('classResult').textContent = '';
    $('recordStatus').textContent = '识别录音…';
    $('progress').textContent = '识别录音…';
    const hash = await digest(
      await file.arrayBuffer().catch(() => {
        $('recordStatus').textContent =
          '无法读取录音，请先下载到本机后重新选择';
        throw Error($('recordStatus').textContent);
      }),
    );
    const id = 'class:' + hash;
    const old = await get('learningEvents', id);
    const models = [
      ...new Set(
        opts.compare ? [settings.omni, settings.alternative] : [opts.model],
      ),
    ];
    const recordingId = 'recording:' + hash;
    if (opts.retain)
      await put('files', { id: recordingId, name: file.name, blob: file });
    if (old && models.every((m) => old.models.includes(m))) {
      if (opts.retain && !old.recordingId) {
        await put('learningEvents', { ...old, recordingId });
        await refresh();
      }
      $('classResult').textContent = old.content;
      $('recordStatus').textContent = '已加载历史分析';
      notify('已加载历史分析');
      return;
    }
    $('progress').textContent = '正在解码音频…';
    const { parts, close } = await recordingParts(file, signal, opts.short),
      analyses = [];
    try {
      for (const m of models) {
        const result = await analyzeParts(hash, m, parts, signal, opts.short);
        analyses.push({
          model: m,
          transcript: dedup(result),
          segments: result.map(({ start, end, observation, inference }) => ({
            start,
            end,
            observation,
            inference,
          })),
        });
      }
    } finally {
      close();
    }
    $('classResult').textContent = analyses
      .map(
        (a) => a.model + '\n' + a.segments.map((s) => s.observation).join('\n'),
      )
      .join('\n\n');
    $('recordStatus').textContent =
      '所有分段已保存。若综合报告生成失败，用相同文件和模型重试即可复用转写。';
    $('progress').textContent = '正在综合教学分析…';
    const ctx = buildContext(state, {
      date: v.date || today(),
      courseId: v.courseId,
    });
    const { value } = await provider.chat({
      task: '课堂综合分析',
      model: settings.synthesis,
      signal,
      prompt:
        evidenceRules +
        '结合教材与历史生成中文报告。转写时间是全局秒，null 表示时间未知，禁止据此推定具体时间。观察时间需加片段起点。去除重叠重复，不假定各段角色编号一致。多模型时比较证据差异。只输出 JSON，所有值用字符串。\n' +
        stringify({
          ...Object.fromEntries(reportFields.map((k) => [k, '分析'])),
          suggestion: '长期档案更新建议',
        }) +
        '\n' +
        stringify({ v, ctx, analyses }),
      validate: (r) => {
        const report = { suggestion: evidenceText(r.suggestion) };
        for (const field of reportFields) {
          report[field] = evidenceText(r[field]);
          check(report[field], '综合报告缺少「' + field + '」');
        }
        return report;
      },
    });
    const content =
      classNotes(v) +
      '\n' +
      reportFields.map((k) => k + ' · ' + value[k]).join('\n');
    const event = eventRecord('classroom_analysis', content, {
      id,
      source: 'audio_analysis',
      verificationStatus: 'ai',
      eventDate: v.date,
      courseId: v.courseId,
      models: [...new Set([...(old?.models || []), ...models])],
      analysis: analyses,
      recordingId: opts.retain || old?.recordingId ? recordingId : null,
      suggestion: value.suggestion,
    });
    if (old?.verificationStatus === 'parent_confirmed') {
      event.content = old.content;
      event.verificationStatus = old.verificationStatus;
      event.comparison = content;
    }
    await put('learningEvents', versioned(old, event));
    $('classResult').textContent = content;
    await refresh();
    $('recordStatus').textContent = '报告已保存，可安排课后训练';
    $('planAfterClass').scrollIntoView({ block: 'center' });
    notify('报告已保存，建议核对后再使用');
  }),
);
