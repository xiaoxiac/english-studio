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
