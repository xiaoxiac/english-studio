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
