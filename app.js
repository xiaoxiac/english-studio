'use strict';
const labels = {
  parent_feedback: '家长反馈',
  training_feedback: '练后反馈',
  textbook_progress: '教材进度',
  classroom_analysis: '课堂记录',
  memory_update: '学习记忆',
  tutor_conversation: '教学助手',
  pronunciation_assessment: '发音评测',
  period_summary: '阶段总结',
  generation_log: '课件生成',
};
const origins = {
  chatgpt_import: 'ChatGPT',
  external_import: '外部导入',
  manual_created: '手动编辑',
  ai_generated: 'AI 生成',
};
const verification = {
  parent_confirmed: '家长确认',
  historical: '历史观察',
  pending: '待补充',
  suggestion: 'AI 建议',
  ai: 'AI 分析 · 待核实',
};
let state = {},
  active = {},
  toastTimer;
function safeMessage(msg) {
  return String(msg).replace(
    /(?:\bsk-[\w.~+/=-]{12,}|\bE[SLBF]1-[\w+/=-]{32,}|Bearer\s+[\w.~+/=-]+)/gi,
    '[已隐藏]',
  );
}
function notify(msg) {
  $('toast').textContent = safeMessage(msg);
  $('toast').hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => ($('toast').hidden = true), 5500);
}
function showError(e) {
  notify(
    e.name === 'AbortError'
      ? '任务已取消，已保存的结果仍可使用'
      : e.message || String(e),
  );
}
function on(id, fn, event = 'click') {
  $(id).addEventListener(event, async (e) => {
    const button =
      e.currentTarget.tagName === 'BUTTON' ? e.currentTarget : null;
    if (button) button.disabled = true;
    try {
      await fn(e);
    } catch (err) {
      showError(err);
    } finally {
      if (button) button.disabled = false;
    }
  });
}
function action(label, fn) {
  return btn(label, async () => {
    try {
      await fn();
    } catch (e) {
      showError(e);
    }
  });
}
function el(tag, text, cls) {
  const n = document.createElement(tag);
  if (text != null) n.textContent = text;
  if (cls) n.className = cls;
  return n;
}
function options(node, choices, value = node.value) {
  node.replaceChildren(
    ...Object.entries(choices).map(([k, v]) => new Option(v, k)),
  );
  if (Object.hasOwn(choices, value)) node.value = value;
}
function form(id, fields) {
  const parent = $(id);
  parent.replaceChildren();
  for (const [key, spec] of Object.entries(fields)) {
    const [title, type = 'text', value = '', max] = Array.isArray(spec)
      ? spec
      : [spec];
    const label = el('label', title);
    const input = el(
      typeof type === 'object'
        ? 'select'
        : type === 'area'
          ? 'textarea'
          : 'input',
    );
    if (input.tagName === 'SELECT') options(input, type);
    else if (type === 'area') {
      label.className = 'wide';
      input.rows = 3;
    } else input.type = type;
    if (type === 'number') {
      input.min = 1;
      input.max = max || 9999;
    }
    input.id = id + '-' + key;
    input.dataset.field = key;
    if (type === 'checkbox') {
      input.checked = !!value;
      label.prepend(input);
    } else {
      if (value !== '') input.value = value;
      label.append(input);
    }
    parent.append(label);
  }
}
function values(id) {
  const data = {};
  for (const input of $(id).querySelectorAll('[data-field]')) {
    if (input.type === 'number') input.required = true;
    if (!input.reportValidity()) throw Error('请检查输入范围');
    data[input.dataset.field] =
      input.type === 'checkbox'
        ? input.checked
        : input.type === 'number'
          ? Number(input.value)
          : input.value.trim();
  }
  return data;
}
function fill(id, data) {
  for (const input of $(id).querySelectorAll('[data-field]')) {
    const value = data[input.dataset.field];
    if (input.type === 'checkbox') input.checked = !!value;
    else input.value = value ?? '';
  }
}
function view(id) {
  for (const n of document.querySelectorAll('article')) n.hidden = n.id !== id;
  for (const b of $('nav').children)
    b.classList.toggle('selected', b.dataset.view === id);
  window.scrollTo(0, 0);
}
for (const b of document.querySelectorAll('[data-view]'))
  b.onclick = () => view(b.dataset.view);
on('cancelJob', () => tasks.forEach((c) => c.abort()));
async function run(fn) {
  const job = newTask();
  try {
    return await fn(job.signal);
  } finally {
    job.finish();
    $('progress').textContent = '';
  }
}
function dailyRangeFields(courses) {
  const container = $('dailyBookRanges');
  if (!container) return;
  const current = new Map(
    [...container.children].map((item) => [
      item.dataset.courseId,
      [...item.querySelectorAll('input')].map((input) => input.value),
    ]),
  );
  container.replaceChildren(
    ...Object.entries(courses).map(([id, title]) => {
      const item = el('fieldset');
      item.dataset.courseId = id;
      item.append(el('legend', title));
      for (const [index, name] of [
        '章节或小册子标题',
        '教材印刷页码范围',
      ].entries()) {
        const label = el('label', name);
        const input = el('input');
        input.value = current.get(id)?.[index] || '';
        input.placeholder = index ? '如 57–62' : '如 Unit 4';
        label.append(input);
        item.append(label);
      }
      return item;
    }),
  );
}
function readDailyRanges() {
  return [...$('dailyBookRanges').children]
    .map((row) => {
      const [chapter, pages] = [...row.querySelectorAll('input')].map((input) =>
        input.value.trim(),
      );
      check(!pages || textbookPageRange(pages), '请核对各教材的印刷页码范围');
      return { courseId: row.dataset.courseId, chapter, pages };
    })
    .filter((scope) => scope.chapter || scope.pages);
}
async function refresh() {
  const [profile, books, events, lessons] = await Promise.all([
    get('profile', 'student'),
    ...['textbooks', 'learningEvents', 'lessons'].map(allRecords),
  ]);
  state = {
    profile: profile || {},
    books,
    events: events.sort(recentFirst),
    lessons: lessons.sort(recentFirst),
  };
  const courses = Object.fromEntries(
    books
      .filter((b) => !b.courseId && !b.archived)
      .map((b) => [
        b.id,
        [b.name, b.edition, b.level].filter(Boolean).join(' '),
      ]),
  );
  const archived = books.filter((b) => !b.courseId && b.archived);
  options(
    $('archivedBook'),
    Object.fromEntries(
      archived.map((b) => [
        b.id,
        [b.name, b.edition, b.level].filter(Boolean).join(' '),
      ]),
    ),
  );
  $('archivedBooks').hidden = !archived.length;
  $('archiveBook').disabled = !Object.keys(courses).length;
  options($('dailyForm-courseId'), { '': '各教材近期学习内容', ...courses });
  dailyRangeFields(courses);
  options($('bookId'), { '': '＋ 添加教材', ...courses });
  options($('transferTarget'), { '': '请选择目标教材', ...courses });
  options($('classForm-courseId'), { '': '未指定', ...courses });
  options(
    $('recordCourse'),
    { '': '未指定 · 仅生成报告', ...courses },
    $('classForm-courseId').value,
  );
  showCourseNote();
  const pending =
    state.profile.review?.filter((w) => w.status !== 'mastered') || [];
  $('reviewToday').textContent = pending.length
    ? '待复习  ·  ' +
      pending
        .slice(0, 12)
        .map((w) => w.word)
        .join('   /   ')
    : '听懂故事，再用自己的话讲出来。';
  const last = events.find((e) => e.type === 'memory_update' && e.eventDate);
  $('due').textContent =
    !last ||
    last.eventDate <= shift(today(), -10) ||
    events.filter(
      (e) => e.type === 'parent_feedback' && e.eventDate > last.eventDate,
    ).length >= 8
      ? '可以整理近期反馈了，所有建议经确认才写入档案。'
      : '上次整理于 ' + last.eventDate;
  updateToday();
  renderLibrary();
  renderEvents();
  renderMaterials();
}
let profileFormBase;
function profileUI() {
  fill('student', state.profile);
  $('words').replaceChildren();
  for (const w of state.profile.review || []) addWord(w);
  profileFormBase = {
    ...state.profile,
    id: 'student',
    ...values('student'),
  };
  cloud.profileDirty = false;
}
function addWord(w = {}) {
  const row = el('div', null, 'reviewRow');
  const word = el('input'),
    note = el('input'),
    status = el('select');
  word.placeholder = '词汇或知识点';
  note.placeholder = '备注（可选）';
  word.setAttribute('aria-label', '复习词汇或知识点');
  note.setAttribute('aria-label', '复习备注');
  status.setAttribute('aria-label', '复习状态');
  word.value = w.word || '';
  note.value = w.note || '';
  options(
    status,
    { needs_review: '待复习', unknown: '待确认', mastered: '已掌握' },
    w.status,
  );
  row.append(
    word,
    status,
    note,
    action('移除', () => {
      cloud.profileDirty = true;
      row.remove();
    }),
  );
  $('words').append(row);
}
function reviewDraft() {
  return Array.from($('words').children, (row) => {
    const [word, status, note] = row.children;
    return reviewItem({
      word: word.value,
      status: status.value,
      note: note.value,
    });
  }).filter((w) => w.word);
}
on('addWord', () => {
  cloud.profileDirty = true;
  addWord();
  $('words').lastElementChild.firstElementChild.focus();
});
on('saveProfile', async () => {
  const base = profileFormBase;
  const draft = { ...base, ...values('student'), review: reviewDraft() };
  check(
    new Set(draft.review.map(reviewKey)).size === draft.review.length,
    '同一复习词汇请只保留一条',
  );
  await transact('profile', 'readwrite', (s) => {
    const store = s('profile');
    const req = store.get('student');
    req.onsuccess = () => {
      // Preserve edits that arrived while the form was open.
      const latest = req.result || { id: 'student' };
      const fields = Object.fromEntries(
        Object.entries(draft).filter(
          ([field, value]) =>
            field !== 'review' && !sameRecord(base[field], value),
        ),
      );
      store.put({
        ...latest,
        ...fields,
        review: mergeReviewDraft(base.review, draft.review, latest.review),
        updatedAt: now(),
      });
    };
  });
  await refresh();
  profileUI();
  notify('档案已保存');
});
function mergeReviewDraft(base = [], draft = [], current = []) {
  // The Save button applies explicitly edited rows, leaving other rows intact.
  const rows = new Map(current.map((w) => [reviewKey(w), reviewItem(w)]));
  const edits = new Map(draft.map((w) => [reviewKey(w), w]));
  for (const w of base) {
    const key = reviewKey(w);
    if (!edits.has(key)) rows.delete(key);
    else if (sameRecord(edits.get(key), reviewItem(w))) edits.delete(key);
  }
  for (const [key, w] of edits) rows.set(key, w);
  return [...rows.values()];
}
function includeWeak(p, words) {
  const review = (p.review || []).map(reviewItem);
  for (const word of terms(words)) {
    const match = review.find((w) => reviewKey(w) === reviewKey({ word }));
    if (match) match.status = 'needs_review';
    else review.push({ word, status: 'needs_review' });
  }
  return { ...p, id: 'student', review, updatedAt: now() };
}
async function saveFeedback(event, weak) {
  await transact(['learningEvents', 'profile'], 'readwrite', (s) => {
    s('learningEvents').put(event);
    if (weak) {
      const request = s('profile').get('student');
      request.onsuccess = () =>
        s('profile').put(includeWeak(request.result || {}, weak));
    }
  });
  if (weak && cloud.profileDirty) {
    const current = includeWeak({ review: reviewDraft() }, weak);
    $('words').replaceChildren();
    current.review.forEach(addWord);
  }
  await refresh();
  if (weak && !cloud.profileDirty) profileUI();
  notify('反馈已保存');
}
on(
  'category',
  () => {
    $('expiryField').hidden = $('category').value !== '临时要求';
  },
  'change',
);
on('saveFeedback', async () => {
  const category = $('category').value,
    eventDate = $('feedbackDate').value,
    expires = category === '临时要求' ? $('expires').value : '';
  check(eventDate && filled($('feedback').value), '请填写日期和反馈');
  check(
    category !== '临时要求' || expires >= eventDate,
    '请填写有效的结束日期',
  );
  await saveFeedback(
    eventRecord('parent_feedback', $('feedback').value, {
      eventDate,
      category,
      expires,
      tags: terms($('weak').value),
    }),
    $('weak').value,
  );
  $('feedback').value = $('weak').value = '';
  $('category').selectedIndex = 0;
  $('expiryField').hidden = true;
});
on('saveQuick', async () => {
  const v = values('quick');
  const content = Object.entries(v)
    .filter(([, val]) => val)
    .map(([k, val]) => k + ' · ' + val)
    .join('\n');
  check(content, '请至少填写一项');
  await saveFeedback(
    eventRecord('training_feedback', content, {
      relatedLessonId: active.id,
      tags: terms(v.薄弱词),
    }),
    v.薄弱词,
  );
  fill('quick', {});
});
function recordCard(e) {
  const box = el('details'),
    summary = el(
      'summary',
      [
        (e.type === 'period_summary' ? e.period : '') ||
          e.eventDate ||
          e.period ||
          '日期未知',
        labels[e.type] || e.type,
        e.category,
        verification[e.verificationStatus],
      ]
        .filter(Boolean)
        .join(' · '),
    );
  const body = el('pre', e.content);
  box.append(summary, body);
  if (e.expires) box.append(el('p', '有效至 ' + e.expires));
  if (e.transcript || e.analysis) {
    const details = el('details');
    details.append(
      el('summary', '查看转写与模型对比'),
      el(
        'pre',
        stringify({
          transcript: e.transcript,
          analysis: e.analysis,
          comparison: e.comparison,
        }),
      ),
    );
    box.append(details);
  }
  if (e.source === 'audio_analysis' && e.pageHint && Array.isArray(e.analysis))
    box.append(
      action('核对教材进度', () => {
        view('classroom');
        reviewProgress(e);
        $('progressReview').scrollIntoView({ block: 'center' });
      }),
    );
  if (e.recordingId)
    box.append(
      action('下载保留的录音', async () => {
        const file = await get('files', e.recordingId);
        check(file?.blob, '请恢复完整 ZIP');
        dl(file.blob, file.name);
      }),
    );
  if (e.suggestion)
    box.append(
      el('pre', '档案建议\n' + e.suggestion),
      action('审阅并加入档案', async () => {
        const note = prompt(
          '请纠正并确认长期观察，临时要求请另存为限时反馈',
          e.suggestion,
        );
        if (!note) return;
        cloud.profileDirty = true;
        $('student-summary').value += '\n' + note;
        view('memory');
        $('student-summary').focus();
        notify('已填入摘要，请核对并保存档案');
      }),
    );
  if (e.history?.length || e.type === 'generation_log') {
    const detail = el('details');
    detail.append(el('summary', '查看记录详情与版本'), el('pre', stringify(e)));
    box.append(detail);
  }
  if (e.type !== 'generation_log')
    box.append(
      action('编辑 / 纠正', () => {
        const area = el('textarea'),
          date = el('input'),
          expiry = el('input');
        area.value = e.content;
        date.type = expiry.type = 'date';
        date.value = e.eventDate;
        expiry.value = e.expires || '';
        const editor = el('div');
        editor.append('日期（未知可留空）', date, area);
        if (e.type === 'parent_feedback')
          editor.append('有效至（限时要求）', expiry);
        editor.append(
          action('保存修订', async () => {
            check(
              filled(area.value) &&
                (e.category !== '临时要求' || expiry.value) &&
                (!expiry.value || (date.value && date.value <= expiry.value)),
              '检查正文及有效日期',
            );
            await put(
              'learningEvents',
              versioned(e, {
                ...e,
                content: area.value,
                eventDate: date.value,
                expires: expiry.value,
                verificationStatus: 'parent_confirmed',
              }),
            );
            await refresh();
          }),
          action('取消', () => editor.remove()),
        );
        box.append(editor);
      }),
      action('删除', async () => {
        if (confirm('删除该记录及其修订历史？')) {
          await removeRecord('learningEvents', e.id);
          await refresh();
        }
      }),
    );
  return box;
}
function renderEvents() {
  timeline();
  periodStats();
  $('reports').replaceChildren(
    ...state.events
      .filter((e) => e.type === 'classroom_analysis')
      .slice(0, 30)
      .map(recordCard),
  );
}
for (const id of ['searchEvents', 'eventType', 'eventDate'])
  on(
    id,
    () => {
      timelineLimit = 30;
      timeline();
    },
    'input',
  );
function renderLibrary() {
  const list = state.lessons.filter((l) =>
    [l.date, l.title, l.text, l.targetVocabulary]
      .join(' ')
      .toLowerCase()
      .includes($('findLesson').value.toLowerCase()),
  );
  $('library').replaceChildren(...list.map(lessonButton));
  if (!list.length)
    $('library').append(
      el('p', '暂无匹配课件。可以粘贴已有材料，或生成新课。', 'muted'),
    );
}
function lessonButton(l) {
  const b = action('', () => openLesson(l));
  b.className = 'lessonCard';
  b.append(
    el(
      'small',
      l.date +
        ' · ' +
        (origins[l.source] || '已保存') +
        (l.voice ? ' · ' + voiceLabel(l.voice) : ''),
    ),
    el('strong', l.title || l.text.slice(0, 48)),
    el('span', lines(l.targetVocabulary)),
  );
  return b;
}
on('findLesson', renderLibrary, 'input');
function displayMeta(l) {
  $('lessonTitle').value = l.title || '';
  $('lessonDate').value = l.date || today();
  fill('lessonMeta', Object.fromEntries(listKeys.map((k) => [k, lines(l[k])])));
  $('original').textContent = [l.original, stringify(l.history || [])].join(
    '\n',
  );
}
function startImported(raw) {
  active = { source: $('origin').value, original: raw };
  displayMeta(active);
}
function oral() {
  if ($('oral').contains(questionAudio)) releaseQuestionAudio();
  $('oral').replaceChildren();
  for (const question of questionRows($('speaking').value)) {
    const item = el('div', null, 'question');
    item.append(el('p', question.q), soundButton('朗读问题', question.q));
    if (question.follow)
      item.append(
        el('p', question.follow),
        soundButton('朗读追问', question.follow),
      );
    item.append(answerDetails(question.a));
    $('oral').append(item);
  }
}
on('speaking', oral, 'input');
on('mergeAnswers', () => {
  $('questions').value = withAnswers($('questions').value, $('answers').value);
  $('answers').value = '';
  changed('questions');
});
async function openLesson(l) {
  active = l;
  displayMeta(l);
  clearTimeout(delay);
  restoreVersion++;
  stop();
  releaseQuestionAudio();
  audio.removeAttribute('src');
  source = null;
  audio.load();
  $('lesson').value = l.text;
  $('speaking').value = l.speaking || '';
  $('questions').value = l.questions || '';
  $('answers').value = '';
  for (const id of ['model', 'voice', 'rate', 'instruction']) {
    if (l[id] != null) {
      if (
        id === 'model' &&
        ![...$('model').options].some((o) => o.value === l.model)
      )
        $('model').add(new Option(l.model, l.model));
      $(id).value = l[id];
    }
    if (id === 'model') voiceList();
  }
  reset();
  updateQuestions();
  oral();
  saveDraft();
  expectedAudio = l.audioName || '';
  if (l.rows?.length && expectedAudio) {
    rows = l.rows;
    pendingMarks = { name: expectedAudio, rows };
    render();
  }
  view('studio');
  const saved =
    l.audioId &&
    (await localAttachment('mp3', l.audioId).catch((e) => {
      showError(e);
      return null;
    }));
  if (active !== l || $('lesson').value !== l.text) return;
  if (saved?.blob) {
    if (saved.imported) {
      setAudio(saved.blob, saved.name, true, false, saved.timing);
      source.id = l.audioId;
    } else attach('whole', saved);
    status('已载入课件音频');
  } else await restoreAudio();
}
on('newLesson', () => {
  $('hide').checked = false;
  return openLesson({ text: '', source: 'manual_created' });
});
on('goImport', () => {
  $('hide').checked = false;
  render();
  $('raw').focus();
});
function editorData() {
  const lesson = {
    ...active,
    version: 1,
    title: $('lessonTitle').value.trim() || $('lesson').value.slice(0, 50),
    date: $('lessonDate').value,
    text: $('lesson').value,
    questions: $('questions').value,
    speaking: $('speaking').value,
    rows,
    audioName: expectedAudio,
    audioId: source?.id || null,
  };
  for (const [key, val] of Object.entries(values('lessonMeta')))
    lesson[key] = lines(active[key]) === val ? active[key] : terms(val);
  for (const id of ['model', 'voice', 'rate', 'instruction'])
    lesson[id] = $(id).value;
  check(filled(lesson.text) && lesson.date, '请填写原文和日期');
  return lesson;
}
async function saveHistory() {
  const d = editorData();
  const previous = d.id ? await get('lessons', d.id) : null;
  if (previous && previous.updatedAt !== active.updatedAt)
    check(
      confirm('其他设备已修改这份课件，仍用当前编辑内容覆盖？旧版会保留。'),
      '已保留两端内容，请先另存当前编辑',
    );
  active = versioned(previous, {
    id: uid(),
    createdAt: now(),
    source: 'manual_created',
    ...d,
    original: d.original || d.text,
  });
  await put('lessons', active);
  displayMeta(active);
  await refresh();
  notify('已保存到训练课件');
}
on('saveHistory', saveHistory);
on('saveEdited', saveHistory);
on('saveLesson', () =>
  dl(
    new Blob([stringify(editorData())], { type: 'application/json' }),
    'English_lesson_' + Date.now() + '.json',
  ),
);
async function importText(raw, origin = $('origin').value) {
  const l = parseImport(raw);
  check(filled(l.text), '未识别原文，请在编辑区分开粘贴');
  await openLesson({ ...l, original: raw, source: origin });
  await saveHistory();
}
on('parse', () => importText($('raw').value));
on('restore', () => $('lessonFile').click());
on(
  'lessonFile',
  async () => {
    const f = $('lessonFile').files[0];
    if (f) await importText(await f.text(), 'external_import');
  },
  'change',
);
on('favorite', async () => {
  check(source?.id, '请先加载本地音频');
  await changeRecord('mp3', source.id, (a) => {
    if (!a) return;
    notify(a.favorite ? '已取消收藏' : '已收藏，不会自动清理');
    return { ...a, favorite: !a.favorite };
  });
});
async function linkAudio() {
  if (!source?.id || !active.id || active.text !== $('lesson').value) return;
  const audioId = source.id;
  const update = {
    audioId,
    audioName: expectedAudio,
    rows,
    model: $('model').value,
    voice: $('voice').value,
    rate: $('rate').value,
    instruction: $('instruction').value,
  };
  const { id, text } = active;
  await changeRecord('lessons', id, (l) =>
    l && l.text === text ? { ...l, ...update } : null,
  );
  if (active.id === id) {
    Object.assign(active, update);
    const lesson = state.lessons.find((l) => l.id === id);
    if (lesson) Object.assign(lesson, update);
  }
}
audio.addEventListener('loadedmetadata', () => linkAudio().catch(showError));
audio.addEventListener('play', () => {
  if (source?.id)
    changeRecord(
      'mp3',
      source.id,
      (r) => r && { ...r, lastPlayed: now() },
    ).catch(showError);
});

const mixedVoices = ['Abby_v3.1', 'Brian_v3.1', 'Emily_v3.1', 'Eric_v3.1'];
let voicePreview;
function selectedVoices() {
  return [...$('voicePool').querySelectorAll('input:checked')].map(
    (input) => input.value,
  );
}
function fillVoicePool(selected) {
  const ids = [...$('ttsVoice').options].map((o) => o.value);
  const hasEnglish = ids.includes(mixedVoices[0]);
  $('voicePreset').hidden = !hasEnglish;
  $('voiceTip').textContent = hasEnglish
    ? '选中英式和美式音色后，优先交替口音。'
    : '要交替英美口音，请选 3.1 Flash。';
  const picks = selected || (hasEnglish ? mixedVoices : ids);
  $('voicePool').replaceChildren();
  for (const accent of ['美式', '英式', '多语种']) {
    const group = ids.filter((id) => voiceInfo.get(id)?.accent === accent);
    if (!group.length) continue;
    const section = el('fieldset');
    section.append(
      el('legend', accent === '多语种' ? accent : accent + '英语'),
    );
    const grid = el('div', null, 'voiceChoices');
    for (const id of group) {
      const { name, gender } = voiceInfo.get(id);
      const label = el('label');
      const box = el('input');
      box.type = 'checkbox';
      box.value = id;
      box.checked = picks.includes(id);
      label.append(box, el('span', name), el('small', gender[0]));
      grid.append(label);
    }
    section.append(grid);
    $('voicePool').append(section);
  }
}
function showVoices(shuffle = false) {
  const random = $('voiceMode').value === 'random';
  $('ttsVoice').parentElement.hidden = random;
  $('randomVoices').hidden = !random;
  if (!random) return;
  const pool = selectedVoices();
  const date = $('dailyForm-date').value,
    days = $('dailyForm-days').valueAsNumber;
  $('voiceSummary').textContent = '选择音色 · 已选 ' + pool.length + ' 种';
  const list = $('voiceSchedule');
  list.replaceChildren();
  $('shuffleVoices').disabled = true;
  if (pool.length < 2) {
    list.textContent = '请至少勾选两种音色，或改用「固定一种」。';
    voicePreview = null;
    return;
  }
  if (!date || !Number.isInteger(days) || days < 1 || days > 14) return;
  const key = JSON.stringify([date, days, $('ttsModel').value, pool]);
  if (shuffle || key !== voicePreview?.key) {
    const voices = rotateVoices(
      pool,
      days,
      (id) => voiceInfo.get(id).accent,
      shuffle ? voicePreview?.voices[0] : undefined,
    );
    voicePreview = { key, voices };
  }
  $('shuffleVoices').disabled = false;
  voicePreview.voices.forEach((id, i) => {
    const row = el('div'),
      day = shift(date, i);
    const weekday = '日一二三四五六'[new Date(day + 'T12:00:00').getDay()];
    row.append(
      el('span', day.slice(5) + ' 周' + weekday),
      el('strong', voiceLabel(id)),
    );
    list.append(row);
  });
}
function setupVoices() {
  for (const id of ['model', 'voice']) {
    const label = el('label', id === 'model' ? 'TTS 模型' : '固定音色');
    const copy = $(id).cloneNode(true);
    copy.id = id === 'model' ? 'ttsModel' : 'ttsVoice';
    if (id === 'voice') label.className = 'wide';
    label.append(copy);
    $('dailyVoice').append(label);
    copy.value = $(id).value;
  }
  voiceList($('ttsModel'), $('ttsVoice'));
  fillVoicePool();
  on(
    'ttsModel',
    () => {
      voiceList($('ttsModel'), $('ttsVoice'));
      fillVoicePool();
      showPlan();
    },
    'change',
  );
  for (const id of ['voiceMode', 'ttsVoice', 'voicePool'])
    on(id, showPlan, 'change');
  on('shuffleVoices', () => {
    showVoices(true);
    showPlan();
  });
  on('voicePreset', () => {
    fillVoicePool();
    showPlan();
  });
  on('clearVoices', () => {
    fillVoicePool([]);
    showPlan();
  });
}
async function restoreVoices(saved) {
  const pref = saved || (await get('syncLocal', 'daily-voices'));
  if (!pref || ![...$('ttsModel').options].some((o) => o.value === pref.tts))
    return;
  $('ttsModel').value = pref.tts;
  voiceList($('ttsModel'), $('ttsVoice'));
  if ([...$('ttsVoice').options].some((o) => o.value === pref.voice))
    $('ttsVoice').value = pref.voice;
  if (Array.isArray(pref.voices)) {
    fillVoicePool(pref.voices);
    $('voiceMode').value = 'random';
  } else {
    $('voiceMode').value = 'fixed';
    fillVoicePool();
  }
  showPlan();
}
function forArticle(c, plan, index) {
  if (!c.voices) return c;
  const { voices, ...single } = c;
  return { ...single, voice: plan[Math.floor(index / c.articles)] };
}
function showPlan() {
  showVoices();
  const start = $('dailyForm-date').value;
  const days = $('dailyForm-days').valueAsNumber;
  const articles = $('dailyForm-articles').valueAsNumber;
  $('planPreview').replaceChildren();
  $('prompt').value = '';
  $('contextSize').textContent = '';
  $('generateDaily').textContent = '生成课件';
  if (
    !start ||
    !Number.isInteger(days) ||
    days < 1 ||
    days > 14 ||
    !Number.isInteger(articles) ||
    articles < 1 ||
    articles > 5
  )
    return;
  for (const { date, focus } of trainingPlan(start, days)) {
    const weekday = '日一二三四五六'[new Date(date + 'T12:00:00').getDay()];
    const row = el('div');
    row.append(el('strong', date + ' 周' + weekday), el('span', focus));
    $('planPreview').append(row);
  }
  $('generateDaily').textContent =
    '生成课件 · ' + days + ' 天 / ' + days * articles + ' 篇';
}
function applyPlan(vacation) {
  const date = $('planClassDate').value;
  check(date, '请先选择上课日期');
  const plan = afterClass(date, vacation);
  $('dailyForm-date').value = plan.date;
  $('dailyForm-days').value = plan.days;
  showPlan();
}
on('regularPlan', () => applyPlan(false));
on('vacationPlan', () => applyPlan(true));
on('planAfterClass', () => {
  $('planClassDate').value = $('classForm-date').value || today();
  $('dailyForm-courseId').value = $('classForm-courseId').value;
  applyPlan(false);
  view('daily');
});
function config(usePlan = true) {
  const c = values('dailyForm');
  const bookRanges = readDailyRanges();
  if (bookRanges.length) c.bookRanges = bookRanges;
  if (c.recentDays === '7') delete c.recentDays;
  check(
    c.date &&
      c.min > 0 &&
      c.min <= c.max &&
      c.articles * c.days > 0 &&
      c.questions &&
      c.speaking &&
      c.model,
    '请检查日期、题数、字数及模型',
  );
  const tts = $('ttsModel').value;
  if (usePlan && $('voiceMode').value === 'random') {
    showVoices();
    const voices = selectedVoices();
    check(voices.length >= 2 && voicePreview, '每天随机至少需要勾选两种音色');
    return { ...c, tts, voices };
  }
  return { ...c, tts, voice: $('ttsVoice').value };
}
function previewMaterialPages(rows) {
  const books = new Map(
    state.books.filter((book) => !book.courseId).map((book) => [book.id, book]),
  );
  const groups = new Map();
  for (const row of rows) {
    const key = JSON.stringify([row.courseId, row.booklet || '']);
    if (!groups.has(key)) {
      const book = books.get(row.courseId);
      const title = book
        ? [book.name, book.edition, book.level].filter(Boolean).join(' ')
        : row.book || '未命名教材';
      groups.set(key, {
        title,
        booklet: row.booklet,
        pages: new Set(),
        unnumbered: 0,
      });
    }
    const group = groups.get(key);
    if (row.page) group.pages.add(String(row.page));
    else group.unnumbered++;
  }
  const list = el('ul', null, 'contextPages');
  for (const { title, booklet, pages, unnumbered } of groups.values()) {
    const row = el('li');
    row.append(el('strong', title), ' · ');
    if (booklet) row.append(booklet.split(/[\\/]/).at(-1), ' · ');
    if (pages.size)
      row.append(
        (booklet ? '小册子页码 ' : '教材印刷页 ') + [...pages].join('、'),
      );
    if (unnumbered)
      row.append((pages.size ? ' · 另有 ' : '') + unnumbered + ' 条未填页码');
    list.append(row);
  }
  if (!groups.size) list.append(el('li', '无'));
  return list;
}
function previewLanguageTargets(ctx) {
  const section = el('div', null, 'contextLanguage');
  section.append(
    el('strong', '词汇、语法与句型候选'),
    el(
      'p',
      '这些是本次预览发给模型的候选。生成后可在课件的「目标词汇」「目标语法」查看实际采用的内容。旧知在生成时可能重新抽样。',
      'muted',
    ),
  );
  if (ctx.config.focus)
    section.append(el('p', '手填重点 · ' + ctx.config.focus));
  const list = el('dl');
  const unique = (items) => {
    const seen = new Set();
    return items
      .map((item) => item.trim())
      .filter((item) => {
        const key = item.toLowerCase();
        if (!key || seen.has(key)) return false;
        seen.add(key);
        return true;
      });
  };
  const progressEvidence = '当前进度补充（无学习日期）';
  const buckets = [
    [
      '近期及指定范围',
      ctx.studyTargets.recent.filter(
        (row) => row.evidence !== progressEvidence,
      ),
      [],
    ],
    [
      progressEvidence,
      ctx.studyTargets.recent.filter(
        (row) => row.evidence === progressEvidence,
      ),
      [],
    ],
    ['本次抽到的旧知', ctx.studyTargets.review, []],
    [
      '薄弱点与待复习词',
      ctx.studyTargets.weak,
      ctx.student.review.map((item) => item.word),
    ],
    [
      '教材参考（补充背景）',
      ctx.material.filter((row) => !row.use.includes('预习')),
      [],
    ],
  ];
  for (const [title, rows, reviewWords] of buckets) {
    const vocabulary = unique([
      ...rows.flatMap((row) =>
        String(row.vocabulary || '').split(/[\n,，、;；]+/),
      ),
      ...reviewWords,
    ]);
    const grammar = unique(
      rows.flatMap((row) => String(row.grammar || '').split(/\n+/)),
    );
    const patterns = unique(
      rows.flatMap((row) => String(row.patterns || '').split(/\n+/)),
    );
    if (!vocabulary.length && !grammar.length && !patterns.length) continue;
    list.append(el('dt', title));
    if (vocabulary.length)
      list.append(el('dd', '词汇 · ' + vocabulary.join('、')));
    if (grammar.length) list.append(el('dd', '语法 · ' + grammar.join(' / ')));
    if (patterns.length)
      list.append(el('dd', '核心句型 · ' + patterns.join(' / ')));
  }
  section.append(
    list.children.length
      ? list
      : el(
          'p',
          '这次没有现成的词汇或语法候选。模型仍可参考已有资料。',
          'muted',
        ),
  );
  return section;
}
$('promptGuidance').textContent = textbookHeadingRule;
function previewContext() {
  const ctx = trainingContext(
    state,
    forArticle(config(), voicePreview?.voices, 0),
  );
  $('prompt').value = promptFor(ctx);
  const size = Math.ceil($('prompt').value.length / 2);
  $('contextSize').replaceChildren(
    el(
      'p',
      '粗估 ' +
        size +
        ' Token · 教材参考 ' +
        ctx.material.length +
        ' 条 · ' +
        ctx.classes.length +
        ' 节课堂 · ' +
        ctx.feedback.length +
        ' 条反馈 · ' +
        '旧知 ' +
        (ctx.studyTargets?.review.length || 0) +
        ' 条 · 教材薄弱点 ' +
        (ctx.studyTargets?.weak.length || 0) +
        ' 条 · ' +
        ctx.summaries.length +
        ' 份总结' +
        (size > 30000 ? ' · 超过 30K 目标，可缩小教材范围' : ''),
    ),
    previewLanguageTargets(ctx),
    el('strong', '教材参考页'),
    previewMaterialPages(ctx.material),
    el(
      'strong',
      '本次重点 · 实际学习日期窗口 ' +
        ctx.studyTargets.from +
        ' 至 ' +
        ctx.studyTargets.through +
        ' · ' +
        ctx.studyTargets.recent.length +
        ' 条重点（含指定范围及无日期的当前进度）',
    ),
    previewMaterialPages(ctx.studyTargets.recent),
  );
  return ctx;
}
on('previewContext', previewContext);
on('copyPrompt', async () => {
  if (!$('prompt').value) previewContext();
  try {
    await navigator.clipboard.writeText($('prompt').value);
    notify('已复制，请在 ChatGPT 中粘贴');
  } catch {
    $('promptDetails').open = true;
    $('prompt').select();
    notify('已全选，请手动复制');
  }
});
async function materialImages(ctx) {
  const images = [];
  for (const b of ctx.material.filter((b) => b.includeImage && b.imageId)) {
    const file = await localAttachment('files', b.imageId);
    check(file?.blob, '缺少选定教材图片，请恢复完整备份或取消附图');
    images.push({
      type: 'image_url',
      image_url: { url: await dataURL(file.blob) },
    });
  }
  return images;
}
on('generateDaily', () =>
  run(async (signal) => {
    const c = config();
    const signature = JSON.stringify(c);
    const previewKey = voicePreview?.key;
    let voicePlan = c.voices ? voicePreview.voices : null;
    await put('syncLocal', {
      id: 'daily-voices',
      tts: c.tts,
      voice: c.voice,
      voices: c.voices,
    });
    $('generated').replaceChildren();
    $('batchTools').hidden = true;
    $('batchStatus').textContent = '';
    const previous = state.lessons.filter(
      (l) => l.batch?.signature === signature,
    );
    let resume = 0;
    const latest = previous.sort((a, b) =>
      b.createdAt.localeCompare(a.createdAt),
    )[0];
    if (latest) {
      const created = previous.filter((l) => l.batch.id === latest.batch.id);
      if (
        created.length < c.days * c.articles &&
        confirm(
          '上次相同配置已有 ' +
            created.length +
            ' 篇。' +
            (voicePlan ? '沿用上次的音色安排，' : '') +
            '继续未完成的部分？',
        )
      ) {
        resume = created.length;
        if (c.voices) {
          const saved = latest.batch.voicePlan;
          check(
            Array.isArray(saved) &&
              saved.length === c.days &&
              saved.every((id) => c.voices.includes(id)),
            '原音色安排不完整，请新建一批课件',
          );
          voicePlan = saved;
          if (voicePreview?.key === previewKey) {
            voicePreview.voices = saved;
            showVoices();
          }
        }
        for (const l of created.sort((a, b) => a.batch.index - b.batch.index))
          $('generated').append(lessonButton(l));
      }
    }
    const batchId = resume ? latest.batch.id : uid();
    currentBatch = batchId;
    await put('syncLocal', { id: 'pending-daily', config: c, batchId });
    for (let i = resume; i < c.days * c.articles; i++) {
      signal.throwIfAborted();
      const ctx = trainingContext(
        state,
        forArticle(c, voicePlan, i),
        i,
        batchId,
      );
      const cfg = ctx.config;
      $('progress').textContent =
        cfg.date + ' · 生成 ' + (i + 1) + ' / ' + c.days * c.articles;
      const { value, entry, raw } = await provider.chat({
        task: '每日课件',
        lessonDate: cfg.date,
        model: c.model,
        prompt: promptFor(ctx),
        media: await materialImages(ctx),
        signal,
        validate: (v) => normalizeLesson(v, cfg),
        retries: 1,
      });
      const lesson = {
        ...value,
        id: uid(),
        batch: {
          signature,
          id: batchId,
          index: i,
          ...(voicePlan ? { voicePlan } : {}),
        },
        createdAt: now(),
        model: c.tts,
        voice: cfg.voice,
        rate: '1.0',
        source: 'ai_generated',
        generator: c.model,
        original: raw,
        feedbackIds: ctx.feedback.map((v) => v.id),
      };
      const log = eventRecord('generation_log', lesson.title, {
        source: 'ai_generated',
        verificationStatus: 'ai',
        relatedLessonId: lesson.id,
        config: cfg,
        seriesLessonIds: ctx.series?.priorLessons.map((l) => l.id),
        usage: entry,
        references: Object.fromEntries(
          [
            'progress',
            'material',
            'classes',
            'summaries',
            'feedback',
            'temporary',
            'previous',
          ].map((k) => [k, ctx[k].map((r) => r.id)]),
        ),
        studyTargetIds: Object.fromEntries(
          ['recent', 'review', 'weak'].map((key) => [
            key,
            ctx.studyTargets[key].map((row) => row.id),
          ]),
        ),
        profileUpdated: state.profile.updatedAt,
      });
      await transact(['lessons', 'learningEvents'], 'readwrite', (s) => {
        s('lessons').put(lesson);
        s('learningEvents').put(log);
      });
      $('generated').append(lessonButton(lesson));
      await refresh();
    }
    await removeRecord('syncLocal', 'pending-daily');
    displayBatch(batchId);
    notify('文字已保存，请核对后合成音频');
    $('generated').scrollIntoView();
  }),
);
on('structure', () =>
  run(async (signal) => {
    const raw = $('raw').value;
    check(filled(raw), '请粘贴原文');
    const { value } = await provider.chat({
      task: '结构识别',
      model: settings.tutor,
      signal,
      prompt:
        '只提取原文，禁止改写、翻译或补充。返回 JSON {"text":"原文","questions":"每行 问题 | 答案","speaking":"每行 问题 | 答案 | 追问"}\n' +
        raw,
      validate: (v) => normalizeLesson(v),
    });
    await openLesson({ ...value, original: raw, source: $('origin').value });
  }),
);
on('audit', () =>
  run(async (signal) => {
    const l = editorData();
    const ctx = buildContext(state, { date: l.date });
    const { value, raw } = await provider.chat({
      task: '课件审核',
      model: settings.daily,
      signal,
      prompt:
        promptFor({
          ...ctx,
          config: {
            ...config(false),
            date: l.date,
            min: 1,
            max: 2000,
            questions: l.questions.split('\n').length,
            speaking: l.speaking.split('\n').length,
          },
        }) +
        '\n审核并改进这份课件，保留主题及结构，修正答案和难度\n' +
        stringify(normalizeLesson(l)),
      validate: (v) => normalizeLesson(v),
    });
    if (
      !l.id ||
      l.text !== active.text ||
      l.questions !== active.questions ||
      l.speaking !== active.speaking
    )
      await saveHistory();
    await openLesson({
      ...value,
      source: 'ai_generated',
      original: raw,
      date: l.date,
      title: '修订 · ' + value.title,
    });
    notify('修订版供预览，确认后另存');
  }),
);
async function assistant(memory) {
  const q = memory
    ? '整理近期反馈、家长偏好、学习进展及待复习点，提出可确认的长期摘要，不写入临时安排。'
    : $('ask').value.trim();
  check(q, '请填写问题');
  await run(async (signal) => {
    const ctx = buildContext(state, { date: today() });
    if (memory) ctx.temporary = [];
    const dialogue = state.events
      .filter((e) => e.type === 'tutor_conversation')
      .slice(0, 5)
      .reverse()
      .map((e) => e.content);
    const { value } = await provider.chat({
      task: memory ? '学习记忆' : '教学助手',
      model: settings.tutor,
      signal,
      prompt:
        '作为儿童英语教学助手，根据家长确认事实回答。区分长期偏好、进度、观察、薄弱点、临时要求和推测。不可从页码或练习完成推断掌握。仅返回 JSON {"answer":"中文回答","suggestion":"建议长期档案补充文字或空字符串"}\n' +
        stringify({ ctx, dialogue, q }),
      validate: (v) => {
        check(
          filled(v.answer) && typeof v.suggestion === 'string',
          '回答格式不正确',
        );
        return v;
      },
    });
    const event = eventRecord(
      memory ? 'memory_update' : 'tutor_conversation',
      q + '\n' + value.answer,
      {
        suggestion: value.suggestion,
        source: 'ai',
        verificationStatus: 'suggestion',
      },
    );
    await put('learningEvents', event);
    $('reply').textContent = value.answer + '\n请在学习记录中查看和确认建议。';
    await refresh();
  });
}
on('chat', () => assistant(false));
on('consolidate', () => assistant(true));
function loadSettings() {
  try {
    settings = {
      ...defaults,
      ...JSON.parse(localStorage.getItem('studio.options')),
    };
  } catch {}
  fill('settingsForm', settings);
}
on('saveSettings', () => {
  const v = values('settingsForm');
  const prices = jsonOutput(v.prices),
    params = jsonOutput(v.params);
  check(
    prices &&
      params &&
      !Array.isArray(prices) &&
      !Array.isArray(params) &&
      v.days &&
      v.budget,
    '请填写有效的配置',
  );
  for (const p of Object.values(prices))
    check(
      p &&
        typeof p === 'object' &&
        Object.values(p).every((n) => Number.isFinite(n) && n >= 0),
      '单价应为非负数',
    );
  check(
    Object.keys(params).every((k) =>
      [
        'max_tokens',
        'temperature',
        'top_p',
        'enable_thinking',
        'thinking_budget',
        'seed',
        'frequency_penalty',
      ].includes(k),
    ),
    '不支持此请求参数',
  );
  settings = v;
  localStorage.setItem('studio.options', JSON.stringify(v));
  $('dailyForm-model').value = v.daily;
  customTTS();
  audioModels();
  notify('设置已保存');
});
on('probeText', () => probeChat(false));
on('probeOmni', () => probeChat(true));
let usageLimit = 30;
on('moreUsage', () => {
  usageLimit += 30;
  return renderUsage();
});
async function renderUsage() {
  const usage = (await allRecords('usage')).sort(recentFirst),
    date = $('usageDate').value || today();
  const { day, month, books } = totals(usage, date);
  const report = (data) =>
    data.length +
    ' 次，已知约 ¥' +
    sumCost(data).toFixed(3) +
    '，未知 ' +
    data.filter((r) => r.cost == null).length +
    ' 次';
  $('costs').textContent =
    '当日全部 ' +
    report(day) +
    ' / 当月常规 ' +
    report(month) +
    ' / 当月教材 ' +
    report(books);
  const current = totals(usage, today());
  const spent = sumCost(current.month) + sumCost(current.books);
  $('budgetAlert').textContent =
    spent >= Math.min(35, settings.budget)
      ? '本月已知合计约 ¥' + spent.toFixed(2) + ' / ' + settings.budget
      : '';
  $('moreUsage').hidden = day.length <= usageLimit;
  $('usageList').replaceChildren(
    ...day.slice(0, usageLimit).map((e) => {
      const d = el('details');
      d.append(
        el(
          'summary',
          e.task +
            ' · ' +
            e.model +
            ' · ' +
            (e.task === '教材解析'
              ? (e.pageSaved
                  ? '教材已保存'
                  : e.success
                    ? '已收到响应，未确认保存'
                    : '请求或读取失败') +
                (e.httpStatus ? ' · HTTP ' + e.httpStatus : '')
              : e.success
                ? '成功'
                : '失败') +
            ' · ' +
            (e.cost == null ? '费用未知' : '约 ¥' + e.cost.toFixed(4)),
        ),
        el('pre', stringify(e)),
      );
      return d;
    }),
  );
}
on(
  'usageDate',
  () => {
    usageLimit = 30;
    return renderUsage();
  },
  'change',
);
async function storageUI() {
  const estimate = await navigator.storage?.estimate?.().catch(() => null);
  const persistent = await navigator.storage?.persist?.().catch(() => false);
  const last = localStorage.getItem('studio.backup');
  $('storage').textContent =
    (estimate
      ? '用量 ' +
        (estimate.usage / 1048576).toFixed(1) +
        ' MB / ' +
        (estimate.quota / 1048576).toFixed() +
        ' MB'
      : '用量未知') +
    ' · ' +
    (persistent ? '已获持久化授权' : '未获持久化授权或不支持') +
    ' · 上次导出 ' +
    (last || '暂无');
  $('backupAlert').hidden = !!last && last >= shift(today(), -7);
  $('backupAlert').textContent = last
    ? '已超过 7 天，建议备份'
    : '建议首次备份';
}
for (const id of ['light', 'full'])
  on(id, async () => {
    ensureUnlocked();
    const full = id === 'full';
    const blob = await makeBackup(full);
    ensureUnlocked();
    const output = await sealBackup(blob, localKeys.backup);
    ensureUnlocked();
    dl(
      output,
      'studio-' + today() + '-Passkey' + (full ? '.zip' : '.json') + '.enc',
    );
    localStorage.setItem('studio.backup', today());
    await storageUI();
    notify('已发起下载，请确认文件已保存');
  });
on('clean', async () => {
  if (confirm('清理全部未收藏的训练音频？课件和时间戳保留。')) {
    await cleanAudio(0, true);
    await storageUI();
    notify('已清理');
  }
});
let pendingBackup;
function clearPreview() {
  $('restoreActions').hidden = true;
  $('summary').textContent = '';
  pendingBackup = null;
}
function previewImport(pack) {
  ensureUnlocked();
  pendingBackup = pack;
  $('replace').hidden = !!(pack.seedVersion || pack.portableVersion);
  $('summary').textContent = pack.seedVersion
    ? '私人初始档案 · 学生 ' +
      pack.data.profile.length +
      '，教材 ' +
      pack.data.textbooks.length +
      '，学习记录 ' +
      pack.data.learningEvents.length +
      '。仅补充缺失记录，不会覆盖同一 ID 的现有进度。'
    : '版本 ' +
      pack.schemaVersion +
      ' · ' +
      (pack.exportedAt || '备份') +
      '\n' +
      Object.entries(pack.data)
        .map(([k, v]) => k + '  ' + v.length)
        .join('\n');
  if (pack.portableVersion)
    $('summary').textContent =
      '应急 JSON · 校验通过 · 只合并缺失记录，已有档案不会被覆盖。建议在新家庭导入。\n' +
      $('summary').textContent;
  $('restoreActions').hidden = false;
}
on('localSeed', async () => {
  clearPreview();
  previewImport(await loadLocalSeed());
});
on(
  'backupFile',
  async () => {
    clearPreview();
    const file = $('backupFile').files[0];
    if (!file) return;
    $('backupFile').value = '';
    ensureUnlocked();
    previewImport(
      await readBackup(
        file.name.endsWith('.enc')
          ? await unlockBackup(file, localKeys.backup)
          : file,
      ),
    );
  },
  'change',
);
for (const id of ['merge', 'replace'])
  on(id, async () => {
    if (
      id === 'replace' &&
      !confirm(
        '覆盖会清空本设备的全部学习记录和附件，轻量备份不含音频或 PDF。确认覆盖？',
      )
    )
      return;
    check(!cloud.controller, '请等待同步结束后再恢复备份');
    if (id === 'replace')
      check(!cloud.session, '请先停止同步，以免覆盖其他设备的记录');
    check(pendingBackup, '请先选择文件');
    if (
      pendingBackup.seedVersion &&
      (await get('meta', 'seed')) &&
      !confirm(
        '初始档案已导入过。本次会补回缺失的教材或记录，可能恢复主动删除的内容。确定继续？',
      )
    )
      return;
    await restoreBackup(pendingBackup, id === 'replace', true);
    if (id === 'replace') await eraseDraft();
    location.reload();
  });
function customTTS() {
  for (const id of ['model', 'ttsModel']) {
    const field = $(id);
    if (!field) continue;
    if (
      settings.extraTTS &&
      ![...field.options].some((o) => o.value === settings.extraTTS)
    )
      field.add(new Option(settings.extraTTS, settings.extraTTS));
  }
}
function setup() {
  form('student', {
    basic: ['基本情况', 'area'],
    age: '年龄',
    grade: '年级',
    ability: ['英语能力与观察', 'area'],
    schedule: ['学习安排', 'area'],
    goals: ['长期目标', 'area'],
    preferences: ['教学偏好', 'area'],
    rules: ['持续教学要求', 'area'],
    weaknesses: ['能力薄弱点', 'area'],
    focus: ['训练方向', 'area'],
    summary: ['长期摘要', 'area'],
  });
  form('lessonMeta', {
    learningObjectives: '学习目标',
    targetVocabulary: '目标词汇',
    targetGrammar: '目标语法',
    sourceReferences: '资料引用',
    reviewSuggestions: '复习建议',
  });
  const choices = (...keys) =>
    Object.fromEntries(['', ...keys].map((k) => [k, k || '未填写']));
  form('quick', {
    难度: ['听力难度', choices('简单', '合适', '偏难')],
    理解: ['理解程度', choices('大部分', '部分', '较少')],
    回答: ['口语长度', choices('单词', '一句', '多句')],
    提示: ['需要提示', choices('是', '否')],
    薄弱词: '未掌握词汇（加入复习）',
    补充: ['自由补充', 'area'],
  });
  form('settingsForm', {
    extraTTS: '附加 TTS 模型（兼容现有接口）',
    daily: '每日生成',
    synthesis: '综合课堂报告',
    omni: 'Omni 主模型',
    alternative: 'Omni 对比模型',
    vision: '教材视觉模型',
    tutor: '教学助手及结构识别',
    params: ['请求参数 JSON', 'area'],
    noJSON: ['关闭 JSON 模式（不兼容时）', 'checkbox'],
    prices: ['模型单价 JSON', 'area'],
    budget: ['合计月预算提醒（元）', 'number'],
    bookBudget: ['教材月预算（元，按已知费用暂停）', 'number'],
    days: ['音频保留天数', 'number'],
  });
  loadSettings();
  customTTS();
  form('dailyForm', {
    date: ['开始日期', 'date', today()],
    days: ['天数', 'number', 1, 14],
    articles: ['每天篇数', 'number', 1, 5],
    min: ['最少词数', 'number', 200],
    max: ['最多词数', 'number', 250],
    questions: ['理解题', 'number', 7],
    speaking: ['口语题', 'number', 12],
    minutes: ['预计分钟', 'number', 30],
    difficulty: ['难度', { 自适应: '自适应', 降低: '降低', 提高: '提高' }],
    courseId: ['重点教材', {}],
    recentDays: [
      '近期学习时间',
      { 7: '最近 7 天', 14: '最近 14 天', 30: '最近 30 天' },
      '7',
    ],
    focus: '重点词汇及语法',
    mix: ['近期 / 薄弱 / 旧知 / 拓展', 'text', '50% / 25% / 15% / 10%'],
    review: ['复习历史薄弱点', 'checkbox', true],
    pronunciation: ['发音练习', 'checkbox'],
    extra: ['本次额外要求', 'area'],
    model: ['生成模型', 'text', settings.daily],
  });
  setupVoices();
  $('planClassDate').value = today();
  on(
    'planClassDate',
    () => {
      if ($('planClassDate').value) applyPlan(false);
    },
    'change',
  );
  for (const id of ['dailyForm-date', 'dailyForm-days', 'dailyForm-articles'])
    on(id, showPlan, 'input');
  showPlan();
  for (const id of ['feedbackDate', 'lessonDate', 'expires', 'usageDate'])
    $(id).value = today();
  $('day').textContent = today().replaceAll('-', '   /   ');
  $('periodEnd').value = today();
  options($('eventType'), { '': '学习记录（不含生成日志）', ...labels });
  setupClassroom();
  oral();
}
async function boot() {
  if (!(await openLocal())) return;
  document.body.classList.remove('initializing');
  restoreDraft();
  setup();
  await initialize();
  await restoreVoices();
  await refresh();
  profileUI();
  if ($('bookId').options.length > 1) $('bookId').selectedIndex = 1;
  await selectBook();
  await cleanAudio(settings.days);
  await storageUI();
  await renderUsage();
  const latestBatch = state.lessons
    .filter((l) => l.batch)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
  if (latestBatch) displayBatch(latestBatch.batch.id);
  startCloud().catch(showError);
  await portableReminder();
  taskState();
}
function registerOffline() {
  if ('serviceWorker' in navigator && location.protocol !== 'file:')
    navigator.serviceWorker
      .register('./sw.js', { updateViaCache: 'none' })
      .catch(() => notify('离线缓存启动失败'));
}
window.addEventListener('DOMContentLoaded', () => {
  if (window.top !== window.self) {
    document.body.replaceChildren(
      document.createTextNode(
        '请直接打开 English Studio，无法在嵌入页面中使用。',
      ),
    );
    return;
  }
  registerOffline();
  boot().catch((e) => {
    document.body.classList.remove('initializing');
    showError(e);
  });
});
