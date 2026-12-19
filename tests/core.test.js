import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
const env = {};
vm.runInNewContext(
  readFileSync('core.js', 'utf8') + '\n' + readFileSync('provider.js', 'utf8'),
  env,
);
const cfg = { date: '2026-01-10', min: 2, max: 4, questions: 1, speaking: 1 };
test('regular and holiday class schedules start the following day', () => {
  for (const [date, start, days] of [
    ['2026-12-10', '2026-12-11', 2],
    ['2026-12-12', '2026-12-13', 1],
    ['2026-12-13', '2026-12-14', 4],
    ['2026-12-31', '2027-01-01', 2],
  ]) {
    assert.deepEqual({ ...env.afterClass(date) }, { date: start, days });
    assert.deepEqual(
      { ...env.afterClass(date, true) },
      { date: start, days: 1 },
    );
  }
});
test('each article follows only its own batch and rechecks temporary feedback by day', () => {
  const plan = { ...cfg, days: 4, articles: 2 };
  const lessons = ['other', 'current', 'current'].map((id, i) => ({
    id: String(i),
    date: cfg.date,
    text: 'Story ' + i,
    batch: { id, index: i - 1 },
  }));
  const events = [
    {
      eventDate: cfg.date,
      expires: cfg.date,
      type: 'parent_feedback',
      content: 'one day',
    },
  ];
  const first = env.trainingContext({ lessons, events }, plan);
  assert.equal(first.temporary.length, 1);
  assert.equal(first.series.priorLessons.length, 0);
  const next = env.trainingContext({ lessons, events }, plan, 2, 'current');
  assert.equal(next.config.date, '2026-01-11');
  assert.equal(next.temporary.length, 0);
  assert.equal(next.series.day, 2);
  assert.equal(next.series.article, 1);
  assert.equal(next.series.priorLessons.length, 2);
  assert.equal(next.series.lastStory, 'Story 2');
  assert.match(env.promptFor(next), /第 2 天，共 4 天/);
});
const lesson = {
  date: cfg.date,
  title: 'Park',
  listeningText: 'A sunny day.',
  listeningQuestions: [{ question: 'Weather?', answer: 'Sunny.' }],
  speakingQuestions: [
    { question: 'Why?', answer: 'I like it.', followUp: 'And you?' },
  ],
  learningObjectives: ['describe'],
  reviewSuggestions: ['retell'],
  sourceReferences: [],
  targetVocabulary: [],
  targetGrammar: [],
};
test('Markdown and plain text preserve the supplied story', () => {
  const story = 'I’m here!  What now?';
  assert.equal(env.parseImport(story).text, story);
  const l = env.parseImport(
    '## 听力原文\n' +
      story +
      '\n**理解问题**\nWhat?\n参考答案\nYes\n口语训练\nReally?',
  );
  assert.equal(l.text, story);
  assert.equal(l.questions, 'What? | Yes');
  assert.equal(l.speaking, 'Really?');
  assert.equal(
    env.parseImport(
      JSON.stringify({ version: 1, text: story, questions: 'Q', rows: [] }),
    ).text,
    story,
  );
});
test('strict contract for generated lessons and one-pass import', () => {
  assert.match(env.normalizeLesson(lesson, cfg).speaking, /And you/);
  for (const invalid of [
    { date: 'x' },
    { title: '' },
    { listeningText: 'short' },
    { listeningQuestions: [] },
    { speakingQuestions: [{ question: '?' }] },
    { reviewSuggestions: null },
  ])
    assert.throws(() => env.normalizeLesson({ ...lesson, ...invalid }, cfg));
  assert.throws(() => env.jsonOutput('not valid'));
});
test('context without any audio or recent change, verified sources and temporary range', () => {
  const events = [
    { eventDate: '2026-01-09', type: 'parent_feedback', content: 'keep' },
    {
      eventDate: '2026-01-01',
      expires: '2026-01-09',
      type: 'parent_feedback',
      content: 'expired',
    },
    {
      eventDate: '2026-01-10',
      expires: '2026-01-10',
      type: 'parent_feedback',
      content: 'active',
    },
    {
      eventDate: '2026-01-10',
      type: 'classroom_analysis',
      verificationStatus: 'pending',
      content: 'placeholder',
    },
  ];
  const books = [
    { id: 'v2', progress: 'p5' },
    { id: 'v1' },
    {
      courseId: 'v2',
      text: 'real text',
      verificationStatus: 'parent_confirmed',
    },
    { courseId: 'v1', text: 'wrong edition' },
    { courseId: 'v2', text: 'unconfirmed', verificationStatus: 'pending' },
  ];
  const ctx = env.buildContext(
    {
      events,
      books,
      lessons: [
        {
          date: '2026-01-09',
          source: 'chatgpt_import',
          title: 'Earlier',
          text: 'Look.',
        },
      ],
      profile: { review: [{ word: 'leaf', status: 'needs_review' }] },
    },
    { ...cfg, courseId: 'v2' },
  );
  const p = env.promptFor(ctx);
  for (const word of ['keep', 'active', 'Earlier', 'leaf', 'real text', 'p5'])
    assert.ok(p.includes(word));
  for (const word of ['expired', 'wrong edition', 'unconfirmed', 'placeholder'])
    assert.ok(!p.includes(word));
  assert.equal(ctx.classes.length, 0);
  assert.equal(env.buildContext({}, cfg).missing.length, 5);
});
test('class evidence excludes transcript and keeps latest five', () => {
  const events = Array.from({ length: 7 }, (_, i) => ({
    type: 'classroom_analysis',
    content: String(i),
    eventDate: '2025-12-1' + i,
    transcript: 'rawPrivate',
  }));
  const c = env.buildContext({ events }, cfg);
  assert.equal(c.classes.length, 5);
  assert.equal(c.classes[0].content, '6');
  assert.ok(!env.promptFor(c).includes('rawPrivate'));
});
test('monthly budget excludes textbook parsing and limits to requested month', () => {
  const usage = [
    { date: '2026-01-01', cost: 39 },
    { date: cfg.date, task: '教材解析', cost: 2 },
    { date: '2025-12-31', cost: 10 },
  ];
  const t = env.totals(usage, cfg.date);
  assert.equal(t.month.length, 1);
  assert.equal(t.books.length, 1);
  assert.equal(t.day.length, 1);
});

test('recording evidence tolerates timestamp formats without inventing time or speakers', () => {
  const part = env.normalizeRecordingPart(
    {
      transcript: [
        { role: '老师', text: 'Hello', seconds: 0 },
        { speaker: '学生', utterance: 'Hi', timestamp: '01:23.50' },
        { 说话人: '老师', 原话: 'How?', 时间: '00:02:03' },
        { text: 'Next', seconds: '12.25秒' },
        { text: 'Bye', seconds: 211 },
        'No speaker',
      ],
      observation: { vocabulary: ['hello'] },
      inference: ['A', 'B'],
    },
    210,
  );
  assert.deepEqual(
    Array.from(part.transcript, (t) => t.seconds),
    [0, 83.5, 123, 12.25, null, null],
  );
  assert.equal(part.transcript[1].role, '学生');
  assert.equal(part.transcript[5].role, '未知');
  assert.match(part.observation, /hello/);
  assert.equal(part.inference, 'A\nB');
  for (const invalid of [
    -1,
    false,
    null,
    '',
    '1:70',
    '12:90:00',
    '2-3',
    '3000ms',
    {},
    Infinity,
  ])
    assert.equal(env.clipSeconds(invalid, 210), null);
});
test('recording evidence rejects broken rows, allows explained silence and separates missing inference', () => {
  for (const invalid of [
    {},
    { transcript: [] },
    { transcript: [null] },
    { transcript: ['Hello', { text: ' ' }] },
    { transcript: [{}], observation: 'Test' },
    { transcript: [], observation: {} },
  ])
    assert.throws(() => env.normalizeRecordingPart(invalid, 10));
  assert.equal(
    env.normalizeRecordingPart(
      { transcript: [], observation: '只有背景音' },
      10,
    ).transcript.length,
    0,
  );
  const part = env.normalizeRecordingPart({ 转写: 'Hello' }, 10);
  assert.equal(part.transcript[0].text, 'Hello');
  assert.match(part.observation, /未知/);
  assert.match(part.inference, /未知/);
});

test('daily voice rotation exhausts each pool, avoids adjacent duplicates and favors alternating accents', () => {
  const pool = ['us1', 'us2', 'uk1', 'uk2'];
  const accent = (v) => v.slice(0, 2);
  for (let i = 0; i < 30; i++) {
    const plan = env.rotateVoices(pool, 14, accent, 'us1');
    assert.equal(plan.length, 14);
    assert.notEqual(plan[0], 'us1');
    for (let j = 1; j < plan.length; j++)
      assert.notEqual(accent(plan[j]), accent(plan[j - 1]));
    for (let j = 0; j < 12; j += 4)
      assert.equal(new Set(plan.slice(j, j + 4)).size, 4);
    const two = env.rotateVoices(pool.slice(0, 2), 14, accent);
    assert.ok(two.every((v, j) => pool.includes(v) && v !== two[j - 1]));
  }
  assert.throws(() => env.rotateVoices(['a', 'a'], 1, accent), /至少/);
});

test('recording progress requires matching teacher evidence of current coverage', () => {
  function hint(text, page = 63, role = '老师', quote = text) {
    return env.pageHint(
      { currentPage: page, pageQuote: quote, pageUse: 'current' },
      [{ transcript: [{ text, role, seconds: 20 }] }],
    );
  }
  assert.ok(hint('Today we finished page sixty-three.').verified);
  assert.ok(hint('我们今天学到了第六十三页。').verified);
  assert.ok(hint('We completed page 63.').verified);
  for (const text of [
    'We reviewed page 63.',
    'Tomorrow we will be reading page 63.',
    'Your homework is on page 63.',
    'We finished page 63 in the workbook.',
    'We finished page 63 last week.',
    'We did page 63 and 64.',
    '我们今天复习了第63页。',
    'Turn to page 63.',
    'Today we finished. Open page 63.',
    'We finished page 63 in another book.',
    'We have not finished page 63.',
    'Have we finished page 63?',
  ])
    assert.equal(hint(text).verified, false, text);
  assert.equal(hint('We finished page 63.', 63, '学生').verified, false);
  assert.equal(hint('We finished page 63.', 65).verified, false);
  assert.equal(
    hint('We finished page 63.', 63, '老师', 'We finished page 64.').verified,
    false,
  );
  assert.equal(env.pageHint({}, []).verified, false);
  const pageQuote = 'We finished page 63.';
  assert.equal(
    env.pageHint({ currentPage: 63, pageUse: 'current', pageQuote }, [
      {
        transcript: [
          { role: '老师', text: pageQuote },
          { role: '老师', text: 'Now we are reading page 64.' },
        ],
      },
    ]).verified,
    false,
  );
  const legacy = env.buildContext(
    { books: [{ id: 'legacy', progress: 'old record 20 to 24' }] },
    cfg,
  );
  assert.equal(legacy.progress[0].progress, '');
  assert.match(legacy.progress[0].progressSource, /待核对/);
  const event = {
    eventDate: cfg.date,
    pageHint: hint('We finished page 63.'),
    courseId: 'book',
  };
  const book = { id: 'book', progress: '第 62 页' };
  assert.equal(env.autoPageReason(book, event, []), '');
  for (const change of [
    { id: 'wrong' },
    { progress: 'p58~62, notes' },
    { progress: '第 64 页' },
    { progress: 'p1' },
    { progressDate: '2026-01-11' },
  ])
    assert.ok(env.autoPageReason({ ...book, ...change }, event, []));
  assert.ok(env.autoPageReason(book, { ...event, enteredPage: '72' }, []));
  assert.ok(
    env.autoPageReason(book, event, [
      { courseId: 'book', type: 'classroom_analysis', eventDate: '2026-01-11' },
    ]),
  );
});
test('current printed page keeps verified content eligible beyond the newest three entries', () => {
  const books = [
    { id: 'book', progress: '第 62 页' },
    ...[68, 67, 66, 65, 63, 62].map((page) => ({
      page: String(page),
      courseId: 'book',
      text: 'Page ' + page,
      verificationStatus: 'parent_confirmed',
    })),
    {
      courseId: 'book',
      page: '62',
      text: 'unverified',
      verificationStatus: 'pending',
    },
  ];
  const { material } = env.buildContext({ books }, cfg);
  assert.ok(material.some((b) => b.text === 'Page 62'));
  assert.ok(
    !material.some((b) => b.text === 'unverified' || b.text === 'Page 65'),
  );
});

test('historical dates, ranges and unknown dates sort without rewriting labels', () => {
  for (const [period, key] of [
    ['截至 2026-12-01 前后', '2026-12-01'],
    ['2026年12月6日至12月10日期间', '2026-12-10'],
    ['2026-12-31 至 2027-1-1', '2027-01-01'],
    ['历史讨论', ''],
    ['2026年2月29日', ''],
  ])
    assert.equal(env.archiveDate({ period }), key);
});
test('whole-book retrieval and growth summaries stay bounded with legacy review entries', () => {
  const books = [
    { id: 'ox', progress: '第 62 页' },
    ...Array.from({ length: 200 }, (_, i) => ({
      courseId: 'ox',
      page: String(i + 1),
      text: i === 1 ? 'sample' : 'lesson',
      verificationStatus: i === 60 ? 'pending' : 'parent_confirmed',
    })),
  ];
  const events = Array.from({ length: 120 }, (_, i) => ({
    type: 'parent_feedback',
    eventDate: '2026-01-08',
    content: 'same',
    category: '长期偏好',
  }));
  events.push({
    type: 'period_summary',
    eventDate: '2026-01-02',
    verificationStatus: 'parent_confirmed',
    content: 'growth',
  });
  const ctx = env.buildContext(
    {
      books,
      events,
      profile: {
        review: [
          { word: 'sample', status: 'needs_review' },
          { word: 'future', status: 'needs_review', nextReview: '2026-01-11' },
        ],
      },
    },
    cfg,
  );
  assert.equal(ctx.material[0].page, '62');
  assert.ok(ctx.material.some((b) => b.page === '2'));
  assert.ok(
    ctx.material.some((b) => b.page === '63' && b.use.includes('预习')),
  );
  assert.ok(ctx.material.every((b) => +b.page <= 64 && +b.page !== 61));
  assert.equal(ctx.feedback.length, 1);
  assert.equal(ctx.summaries[0].content, 'growth');
  assert.equal(ctx.student.review.length, 2);
  assert.ok(ctx.student.review.every((row) => !('nextReview' in row)));
});

test('textbook extraction accepts table rows, lists, numbers and omitted fields without accepting empty output', () => {
  const row = env.normalizeTextbookPage({
    unit: 2,
    lesson: null,
    text: [{ Listening: 'Names', Speaking: 'Greetings' }, 'Example'],
    vocabulary: ['word', 'phrase'],
  });
  assert.equal(row.unit, '2');
  assert.equal(row.grammar, '');
  assert.equal(row.lesson, '');
  assert.equal(row.vocabulary, 'word\nphrase');
  assert.equal(row.text, 'Listening · Names\nSpeaking · Greetings\nExample');
  for (const v of [
    {},
    { name: 'Chapter' },
    { goals: [] },
    { text: { error: 'no' } },
    { vocabulary: true },
  ])
    assert.throws(() => env.normalizeTextbookPage(v));
});

test('daily replies accept only unambiguous wrappers and retain content checks', () => {
  const item = { date: cfg.date, listeningText: 'A sample.' };
  for (const value of [
    [item],
    { lessons: [item] },
    JSON.stringify([item]),
    [{ ...item, date: '2025-01-01' }, item],
  ]) {
    const result = env.dailyLessonObject(value, cfg.date);
    assert.equal(result.date, cfg.date);
    assert.throws(() => env.normalizeLesson(result, cfg), /标题/);
  }
  for (const value of [
    [],
    [item, item],
    null,
    [{ date: '2025-01-01' }, { date: '2025-01-02' }],
  ])
    assert.throws(() => env.dailyLessonObject(value, cfg.date));
});

test('weekly training takes verified dated pages across books, samples older knowledge and keeps weak words in the profile', () => {
  const material = (courseId, id, date, fields = {}) => ({
    courseId,
    id,
    date,
    vocabulary: id,
    grammar: 'A pattern',
    verificationStatus: 'parent_confirmed',
    ...fields,
  });
  const fixture = {
    profile: { review: [{ word: 'weak', status: 'needs_review' }] },
    books: [
      { id: 'od', name: 'Oxford Discover', progress: '第 4–8 页' },
      { id: 'school', name: 'School', supplement: true },
      { id: 'old', name: 'Archive', archived: true },
      material('od', 'focus', '2026-01-08', { page: '6' }),
      material('school', 'boundary', '2026-01-04'),
      material('old', 'archived', '2026-01-09'),
      material('od', 'weak', '2026-01-02'),
      material('od', 'older', '2026-01-03'),
      material('school', 'later', '2026-01-11'),
      material('od', 'not checked', '2026-01-09', {
        verificationStatus: 'pending',
      }),
      material('od', 'ahead', '2026-01-09', { page: '12' }),
      material('school', 'undated', ''),
    ],
  };
  const collect = (x) => Array.from(x, (item) => item.id);
  const result = env.trainingContext(fixture, { ...cfg, days: 1, articles: 1 });
  assert.deepEqual(collect(result.material), ['focus', 'boundary']);
  assert.deepEqual(collect(result.studyTargets.review), ['older']);
  assert.deepEqual(
    result.student.review.map((w) => w.word),
    ['weak'],
  );
  const disabled = env.trainingContext(fixture, {
    ...cfg,
    days: 1,
    articles: 1,
    review: false,
  });
  assert.equal(disabled.student.review.length, 0);
});

test('daily reference pages follow current progress, explicit ranges and dated fallback', () => {
  const state = {
    books: [
      {
        id: 'A',
        name: 'A',
        progress: '第 57–62 页',
        progressDate: '2025-11-07',
      },
      { id: 'B', name: 'B' },
      { id: 'C', name: 'C' },
      { id: 'D', name: 'D', progress: '第 10 页' },
      {
        id: 'single-progress',
        courseId: 'D',
        page: '10',
        vocabulary: 'shoe',
        verificationStatus: 'parent_confirmed',
      },
      {
        id: 'dated-older-in-range',
        courseId: 'A',
        date: '2025-12-01',
        page: '59',
        vocabulary: 'rabbit',
        verificationStatus: 'parent_confirmed',
      },
      {
        id: 'headings-only',
        courseId: 'A',
        page: '60',
        vocabulary: 'KEY VOCABULARY 关键词汇、TIME EXPRESSIONS 时间表达法',
        verificationStatus: 'parent_confirmed',
      },
      {
        id: 'in-range',
        courseId: 'A',
        page: '58',
        vocabulary: 'cat',
        verificationStatus: 'parent_confirmed',
      },
      {
        id: 'outside',
        courseId: 'A',
        date: '2026-01-09',
        page: '65',
        vocabulary: 'dog',
        verificationStatus: 'parent_confirmed',
      },
      {
        id: 'chapter',
        courseId: 'B',
        page: '3',
        booklet: 'Level C/Fox.pdf',
        vocabulary: 'fox',
        verificationStatus: 'parent_confirmed',
      },
      {
        id: 'excluded',
        courseId: 'B',
        page: '3',
        booklet: 'Level C/Dog.pdf',
        date: '2026-01-09',
        vocabulary: 'dog',
        verificationStatus: 'parent_confirmed',
      },
      {
        id: 'two-weeks',
        courseId: 'C',
        date: '2025-12-30',
        vocabulary: 'old',
        verificationStatus: 'parent_confirmed',
      },
    ],
  };
  assert.deepEqual(
    { ...env.textbookPageRange('第 57–62 页') },
    { start: 57, end: 62 },
  );
  const config = {
    ...cfg,
    days: 1,
    articles: 1,
    recentDays: 14,
    bookRanges: [{ courseId: 'B', chapter: 'Fox', pages: '1-4' }],
  };
  const result = env.trainingContext(state, config);
  assert.deepEqual(
    Array.from(result.material, (x) => x.id),
    [
      'headings-only',
      'dated-older-in-range',
      'in-range',
      'chapter',
      'two-weeks',
      'single-progress',
    ],
  );
  assert.equal(
    result.material.find((x) => x.id === 'headings-only').vocabulary,
    '',
  );
  assert.equal(
    result.material.find((x) => x.id === 'chapter').use,
    '本次指定范围',
  );
  assert.equal(
    result.material.find((x) => x.id === 'two-weeks').use,
    '近期有实际学习日期',
  );
  assert.equal(result.studyTargets.review.length, 0);
  assert.equal('recent' in result.studyTargets, false);
});
