import { setupLocal, unlockLocal, setKey, fakeKey } from './local-helpers.js';
const fixtureKey = fakeKey();
// A deterministic test authenticator survives browser-process restarts.
// Actual virtual WebAuthn is separately exercised by device.js and pairing.js.
const fixturePRF = Array.from(crypto.getRandomValues(new Uint8Array(32)));
import { chromium } from 'playwright-core';
import { serve } from './serve.js';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const server = await serve(),
  origin = 'http://localhost:' + server.address().port;
const dir = await mkdtemp(join(tmpdir(), 'english-studio-test-'));
let browser, page;
const errors = [];
const ui = (id) => page.locator('#' + id);
const wait = (fn) => page.waitForFunction(fn, null, { timeout: 6500 });
const run = (fn) => page.evaluate(fn);
const view = (id) => page.locator('nav [data-view="' + id + '"]').click();
async function start(first = false) {
  browser = await chromium.launchPersistentContext(dir, {
    channel: process.env.CHROME_CHANNEL || 'chrome',
    viewport: { width: 375, height: 812 },
  });
  page = browser.pages()[0];
  page.setDefaultTimeout(6000);
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('dialog', (d) => d.accept());
  await page.addInitScript((bytes) => {
    Object.defineProperty(navigator, 'credentials', {
      value: {
        create: async () => ({ rawId: new Uint8Array(32).buffer }),
        get: async () => ({
          rawId: new Uint8Array(32).buffer,
          getClientExtensionResults: () => ({
            prf: { results: { first: Uint8Array.from(bytes).buffer } },
          }),
        }),
      },
    });
  }, fixturePRF);
  await page.goto(origin);
  if (first) await page.waitForSelector('#pairCreate');
  else await unlockLocal(page);
}
try {
  await start(true);
  await run(async () => {
    const db = await database;
    db.close();
    await new Promise((resolve, reject) => {
      const req = indexedDB.deleteDatabase('studio.audio');
      req.onsuccess = resolve;
      req.onerror = reject;
    });
    await new Promise((resolve, reject) => {
      const open = indexedDB.open('studio.audio', 1);
      open.onupgradeneeded = () =>
        open.result
          .createObjectStore('mp3')
          .put({ name: 'old.mp3', blob: new Blob(['old']) }, 'legacy');
      open.onsuccess = () => {
        open.result.close();
        resolve();
      };
      open.onerror = reject;
    });
    localStorage.setItem('studio.key', 'test-secret');
    localStorage.setItem(
      'studio.draft',
      JSON.stringify({
        lesson: 'Old text.',
        questions: 'Question?',
        speaking: '',
      }),
    );
  });
  await page.reload();
  await setupLocal(page);
  await wait(() => state.lessons?.length === 1);
  assert.equal(await run(async () => (await cache('legacy')).blob.size), 3);
  await run(async () => {
    const seed = {
      schemaVersion: 2,
      seedVersion: 1,
      data: {
        profile: [{ id: 'student', grade: 'Test' }],
        textbooks: [],
        learningEvents: [],
      },
    };
    await restoreBackup(validateBackup(seed));
    await put('profile', { id: 'student', grade: 'Updated' });
    await restoreBackup(seed);
    await refresh();
  });
  await ui('feedback').fill('practice tomorrow');
  await ui('saveFeedback').click();
  await wait(() => state.events.length === 1);
  await browser.close();
  await start();
  assert.equal(await run(() => state.profile.grade), 'Updated');
  assert.equal(await run(() => state.events.length), 1);
  console.log('PASS migration, one-time seed, browser restart');
  for (const section of [
    'home',
    'studio',
    'memory',
    'books',
    'classroom',
    'options',
    'daily',
  ]) {
    await view(section);
    assert.equal(
      await run(() => document.documentElement.scrollWidth),
      375,
      section,
    );
  }
  await view('studio');
  await ui('raw').fill(
    '## Listening Text\nHere we go.\n## Questions\nWhere? | Here we go.\n## Speaking\nHow? | Walk. | Why?',
  );
  await ui('parse').click();
  await wait(() => state.lessons.length === 2);
  assert.equal(await ui('lesson').inputValue(), 'Here we go.');
  await ui('saveHistory').click();
  await wait(() => active.history?.length === 1);
  await view('daily');
  await ui('previewContext').click();
  const prompt = await ui('prompt').inputValue();
  assert.match(prompt, /practice tomorrow/);
  assert.match(prompt, /Here we go/);
  console.log('PASS mobile navigation, feedback and local import without key');
  let dailyCalls = 0,
    ttsCalls = 0,
    omniCalls = 0,
    pdfCalls = 0,
    synthesisCalls = 0;
  let failAudio = true,
    failAt = 0,
    malformedAt = 0;
  const seriesPrompts = [],
    spokenVoices = [];
  const wav = await run(() => {
    const bytes = wavChunk(
      { numberOfChannels: 1, getChannelData: () => new Float32Array(16000) },
      0,
      1,
    );
    return dataURL(bytes);
  });
  const encoded = wav.split(',')[1];
  await page.route('https://**.aliyuncs.com/**', async (route) => {
    if (route.request().url() === 'https://audio-test.aliyuncs.com/demo.wav') {
      assert.equal(route.request().headers().authorization, undefined);
      return route.fulfill({
        contentType: 'audio/wav',
        body: Buffer.from(encoded, 'base64'),
      });
    }
    const req = route.request(),
      body = req.postDataJSON();
    if (req.headers().authorization === 'Bearer invalid-cors-test-key') {
      assert.deepEqual(body.messages, [{ role: 'user', content: 'test' }]);
      assert.equal(body.model, 'qwen3.5-omni-plus');
      return route.fulfill({ status: 401, body: 'expected probe response' });
    }
    assert.ok(req.headers().authorization === 'Bearer ' + fixtureKey);
    const respond = (parts) =>
      route.fulfill({
        contentType: 'text/event-stream',
        body: parts.map((v) => 'data: ' + JSON.stringify(v) + '\n\n').join(''),
      });
    if (body.input && !req.headers()['x-dashscope-sse']) {
      return route.fulfill({
        json: {
          output: {
            audio: { url: 'https://audio-test.aliyuncs.com/demo.wav' },
          },
        },
      });
    }
    if (body.input) {
      ttsCalls++;
      spokenVoices.push(body.input.voice);
      return respond([
        {
          request_id: 'speech',
          output: {
            type: 'sentence-synthesis',
            original_text: body.input.text,
            sentence: {
              words: [{ text: body.input.text, begin_time: 0, end_time: 900 }],
            },
            audio: { data: encoded },
          },
        },
        { usage: { characters: 11 }, output: { finish_reason: 'stop' } },
      ]);
    }
    const content = body.messages[0].content;
    let value;
    if (Array.isArray(content) && content[0].type === 'input_audio') {
      omniCalls++;
      if (failAudio || omniCalls === failAt)
        return route.fulfill({ status: 502, body: 'failed' });
      value =
        omniCalls === malformedAt
          ? {
              transcript: [{ role: '学生', seconds: 1 }],
              observation: 'no text',
            }
          : {
              transcript: [
                { speaker: '老师', seconds: '00:00.2', text: 'Test' },
                { role: '学生', seconds: 900, text: 'Hi' },
              ],
              observation: ['Observed'],
              inference: null,
            };
    } else if (Array.isArray(content)) {
      pdfCalls++;
      value = {
        name: 'Test page',
        unit: 1,
        lesson: null,
        text: [{ Listening: 'Sample', Speaking: 'Talk' }],
        vocabulary: ['Sample', 'Words'],
      };
    } else if (
      content.includes('综合') ||
      content.includes('转写时间是全局秒')
    ) {
      synthesisCalls++;
      value = await run(() => ({
        ...Object.fromEntries(reportFields.map((k) => [k, 'unknown'])),
        复习: ['Review A', 'Review B'],
        suggestion: 'Review',
      }));
    } else {
      dailyCalls++;
      if (content.includes('这是连续训练')) {
        seriesPrompts.push(content);
        if (seriesPrompts.length === 3)
          return route.fulfill({ status: 503, body: 'interrupted' });
      }
      value = {
        title: 'Mock lesson',
        date: content.match(/必须使用 (\d{4}-\d{2}-\d{2})/)[1],
        listeningText: content.includes('这是连续训练')
          ? 'Story number ' +
            ['one', 'two', 'three', 'four'][
              Number(content.match(/连续训练的第 (\d+)/)[1]) - 1
            ] +
            '.'
          : 'A new day.',
        learningObjectives: ['learn'],
        reviewSuggestions: ['repeat'],
        targetGrammar: [],
        sourceReferences: [],
        targetVocabulary: [],
        listeningQuestions: [{ question: 'When?', answer: 'Today.' }],
        speakingQuestions: [{ question: 'Tell me.', answer: 'I can.' }],
      };
      if (!content.includes('practice tomorrow'))
        errors.push('No feedback in model context');
    }
    return respond([
      {
        id: 'mock',
        choices: [
          {
            delta: {
              content:
                dailyCalls === 1 && !Array.isArray(content) && !synthesisCalls
                  ? 'invalid'
                  : JSON.stringify(
                      typeof content === 'string' &&
                        content.includes('这是连续训练')
                        ? [value]
                        : value,
                    ),
            },
            finish_reason: 'stop',
          },
        ],
      },
      { usage: { prompt_tokens: 50, completion_tokens: 20 }, choices: [] },
    ]);
  });
  await view('options');
  await setKey(page, fixtureKey);
  await ui('saveSettings').click();
  assert.equal(await run(() => localStorage.getItem('studio.key')), null);
  await view('studio');
  await ui('sample').click();
  await wait(() => !preview.hidden && preview.src.startsWith('blob:'));
  await run(() => preview.pause());
  await ui('generate').click();
  await wait(() => source?.timed && audio.duration > 0);
  assert.equal(await run(() => rows[0].end), 0.9);
  await wait(
    () =>
      tasks.size === 0 && $('status').textContent.includes('问答音频已就绪'),
  );
  assert.equal(
    await run(async () => !!(await cache(requestBody('Where?', true)))),
    true,
  );
  assert.equal(
    await run(async () => !!(await cache(requestBody('Why?', true)))),
    true,
  );
  assert.equal(
    await run(async () => !!(await cache(requestBody('Walk.', true)))),
    true,
  );
  assert.equal(await run(() => answerReference('Here we go.').index), 0);
  assert.deepEqual(
    await run(() => {
      const original = rows;
      rows = [
        { start: 0, end: 0.7 },
        { start: 1, end: 1.5 },
      ];
      const early = sentencePlaybackStart(1);
      rows[1].startManual = true;
      const manual = sentencePlaybackStart(1);
      rows = original;
      return [early, manual];
    }),
    [0.84, 1],
  );
  assert.deepEqual(
    await run(() => {
      const original = rows;
      rows = [
        { start: 0, end: 0.4 },
        { start: 0.55, end: 0.72 },
        { start: 0.71, end: 0.92 },
      ];
      const values = [
        sentencePlaybackEnd(0, 1),
        sentencePlaybackEnd(1, 1),
        sentencePlaybackEnd(2, 1),
      ];
      rows[0].endManual = true;
      values.push(sentencePlaybackEnd(0, 1));
      rows = original;
      return values.map((n) => Math.round(n * 1000));
    }),
    [510, 720, 1000, 400],
  );
  await run(() => {
    $('repeat').value = '2';
    window.originalSentences = rows;
    rows = [{ ...rows[0], end: 0.55 }];
    playSegment(0);
  });
  await wait(() => mode === 'gap');
  assert.ok(await run(() => audio.currentTime >= 0.78 && remain === 1));
  await wait(() => mode === 'idle' && remain === 0);
  await run(() => {
    rows = window.originalSentences;
    delete window.originalSentences;
    $('repeat').value = '1';
  });
  await run(() => playSegment(0));
  await wait(() => mode === 'segment' && !audio.paused);
  await run(() => toggleSegment(0));
  assert.equal(await run(() => mode), 'paused-segment');
  await run(() => toggleSegment(0));
  await wait(() => mode === 'segment' && !audio.paused);
  await run(() => stop());
  await ui('wordLookup').check();
  await run(() => {
    window.studyChat = provider.chat;
    provider.chat = async () => ({ value: '这里' });
  });
  await page.locator('#sentences .lookupWord').first().click();
  await wait(() => $('sentences').textContent.includes('这里'));
  await run(() => {
    provider.chat = window.studyChat;
    delete window.studyChat;
  });
  await ui('wordLookup').uncheck();
  await page.locator('#qa button').first().click();
  await wait(() => !questionAudio.paused);
  await page.locator('#qa details summary').click();
  await page.locator('#qa details button').click();
  await wait(() => !audio.paused && questionAudio.paused);
  await ui('stop').click();
  await run(() => window.scrollTo(0, 800));
  await wait(
    () =>
      window.scrollY > 100 &&
      document.querySelector('header').getBoundingClientRect().top === 0,
  );
  await ui('generate').click();
  await wait(() => $('status').textContent.includes('缓存'));
  assert.equal(ttsCalls, 5);
  await ui('favorite').click();
  await wait(() => $('toast').textContent.includes('已收藏'));
  await ui('whole').click();
  await wait(() => audio.currentTime > 0);
  await ui('stop').click();
  await ui('hide').check();
  assert.equal(await ui('lesson').isHidden(), true);
  await ui('hide').uncheck();
  console.log('PASS mock TTS, timing, playback, reuse, hiding');
  await view('classroom');
  await ui('recording').setInputFiles({
    name: 'test.wav',
    mimeType: 'audio/wav',
    buffer: Buffer.from(encoded, 'base64'),
  });
  await ui('audioOptions-mode').selectOption('parts');
  await ui('audioOptions-model').selectOption('qwen3.5-omni-plus');
  await ui('probeRecording').click();
  await wait(() => $('recordProbeStatus').textContent.includes('HTTP 401'));
  assert.equal(omniCalls, 0);
  await ui('audioOptions-consent').check();
  await ui('classForm-content').fill('observation');
  await ui('analyze').click();
  await wait(() => $('toast').textContent.includes('502'));
  assert.equal(await ui('classForm-content').inputValue(), 'observation');
  await view('daily');
  for (const [k, v] of Object.entries({
    min: 2,
    max: 5,
    questions: 1,
    speaking: 1,
  }))
    await ui('dailyForm-' + k).fill(String(v));
  await ui('generateDaily').click();
  await wait(() => state.lessons?.length === 3);
  assert.equal(dailyCalls, 2);
  await page.locator('#generated button').click();
  assert.equal(await ui('lesson').inputValue(), 'A new day.');
  assert.match(await ui('oral').innerText(), /Tell me/);
  assert.equal(ttsCalls, 5);
  console.log(
    'PASS failed audio leaves inputs, independent generation, invalid JSON retry, player',
  );
  failAudio = false;
  await view('classroom');
  await ui('analyze').click();
  await wait(() => state.events.some((e) => e.source === 'audio_analysis'));
  await ui('analyze').click();
  await wait(() => $('toast').textContent.includes('已加载历史分析'));
  assert.match(await ui('classResult').textContent(), /Review A\nReview B/);
  assert.equal(omniCalls, 2);
  assert.equal(synthesisCalls, 1);
  assert.deepEqual(
    await run(() =>
      state.events
        .find((e) => e.source === 'audio_analysis')
        .analysis[0].transcript.map((t) => [t.role, t.seconds, t.text]),
    ),
    [
      ['老师', 0.2, 'Test'],
      ['学生', null, 'Hi'],
    ],
  );
  const split = await run(async () => {
    const buf = {
      numberOfChannels: 1,
      getChannelData: () => new Float32Array(230 * 16000),
    };
    const file = new File([wavChunk(buf, 0, 230)], 'long.wav');
    const parts = await audioParts(file, await file.arrayBuffer());
    return parts.map((p) => [p.start, p.end, p.get().size]);
  });
  assert.deepEqual(split, [
    [0, 210, 6720044],
    [207, 230, 736044],
  ]);
  failAt = omniCalls + 2;
  await run(async () => {
    const blob = wavChunk(
      { numberOfChannels: 1, getChannelData: () => new Float32Array(16000) },
      0,
      1,
    );
    window.segments = [
      { start: 0, end: 210 },
      { start: 207, end: 230 },
    ].map((p) => ({ ...p, format: 'wav', get: () => blob }));
    try {
      await run((signal) =>
        analyzeParts('long', settings.omni, segments, signal),
      );
    } catch (e) {
      if (!e.message.includes('502')) throw e;
    }
  });
  assert.equal(omniCalls, failAt);
  const count = await run(() =>
    run(
      async (signal) =>
        (await analyzeParts('long', settings.omni, segments, signal)).length,
    ),
  );
  assert.equal(omniCalls, failAt + 1);
  assert.equal(count, 2);
  const previousCalls = omniCalls;
  malformedAt = previousCalls + 5;
  const stopped = await run(async () => {
    window.nineParts = Array.from({ length: 9 }, (_, index) => ({
      ...segments[0],
      start: 207 * index,
      end: 207 * index + 210,
    }));
    window.tryNine = () =>
      run((signal) =>
        analyzeParts('nine', 'qwen3.5-omni-plus', nineParts, signal),
      );
    return tryNine().then(
      () => '',
      () => $('recordStatus').textContent,
    );
  });
  assert.match(stopped, /第 5 \/ 9 段.*第 1 句缺少原话.*已完成 4 段/);
  assert.equal(omniCalls, previousCalls + 5);
  const resumed = await run(async () => {
    const rows = await tryNine();
    return [
      rows.length,
      rows[4].transcript[0].seconds,
      rows[4].transcript[1].seconds,
    ];
  });
  assert.deepEqual(resumed, [9, 828.2, null]);
  assert.equal(omniCalls, previousCalls + 10);
  console.log(
    'PASS nine-part Omni analysis, precise validation errors and resume from segment five',
  );
  const diagnostic = await run(async () => {
    const original = window.fetch;
    const controller = new AbortController();
    let sends = 0;
    const fail = async () => {
      throw new TypeError('Load failed');
    };
    const attempt = async (id, get) => {
      try {
        await analyzeParts(
          id,
          settings.alternative,
          [{ start: 0, end: 210, format: 'wav', get }],
          controller.signal,
        );
        return 'unexpected success';
      } catch {
        return $('recordStatus').textContent;
      }
    };
    try {
      window.fetch = () => {
        sends++;
        return fail();
      };
      const decode = await attempt('decode-error', fail);
      const upload = await attempt(
        'upload-error',
        () => new Blob([new Uint8Array(6720044)]),
      );
      window.fetch = async () => {
        sends++;
        return new Response(
          new ReadableStream({
            start(ctrl) {
              ctrl.error(new TypeError('Load failed'));
            },
          }),
          { headers: { 'content-type': 'text/event-stream' } },
        );
      };
      const interrupted = await attempt('response-error', segments[0].get);
      const done = await readChat(
        new Response(
          new ReadableStream({
            start(ctrl) {
              ctrl.enqueue(
                new TextEncoder().encode(
                  'data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n',
                ),
              );
            },
          }),
          { headers: { 'content-type': 'text/event-stream' } },
        ),
        {},
        controller.signal,
      );
      return { decode, upload, interrupted, sends, done };
    } finally {
      window.fetch = original;
    }
  });
  assert.match(diagnostic.decode, /本机读取或解码失败/);
  assert.match(diagnostic.upload, /8\.96 MB.*未取得 HTTP 响应.*短段上传/);
  assert.match(diagnostic.interrupted, /读取结果时连接中断/);
  assert.equal(diagnostic.sends, 2);
  assert.equal(diagnostic.done, 'ok');
  console.log(
    'PASS credential-free Omni probe, decode/network/stream diagnostics and no paid retry',
  );
  const streaming = await run(async () => {
    const blob = wavChunk(
      {
        numberOfChannels: 1,
        getChannelData: () => new Float32Array(230 * 16000).fill(0.25),
      },
      0,
      230,
    );
    const { parts, close } = await streamingParts(
      new File([blob], 'long.wav'),
      new AbortController().signal,
    );
    try {
      const last = await parts.at(-1).get();
      const signal = new AbortController().signal;
      const short = await shortPlan('new-audio', settings.omni, parts, signal);
      const reused = await shortPlan('long', settings.omni, parts, signal);
      const small = await short[1].get();
      return [
        short.map((p) => [p.start, p.end]),
        small.size,
        reused.map((p) => [p.start, p.end]),
        parts.length,
        last.size,
        new DataView(await last.arrayBuffer()).getInt16(444, true) > 0,
      ];
    } finally {
      close();
    }
  });
  assert.deepEqual(streaming, [
    [
      [0, 72],
      [69, 141],
      [138, 210],
      [207, 230],
    ],
    2304044,
    [
      [0, 210],
      [207, 230],
    ],
    2,
    736044,
    true,
  ]);
  const shortCalls = omniCalls;
  failAt = shortCalls + 2;
  const shortStatus = await run(async () => {
    const parts = wavParts(210, segments[0].get);
    const attempt = () =>
      run((signal) =>
        analyzeParts('short-test', settings.alternative, parts, signal, true),
      );
    const stopped = await attempt().then(
      () => '',
      () => $('recordStatus').textContent,
    );
    return [stopped, (await attempt()).length];
  });
  assert.match(shortStatus[0], /第 2 \/ 3 段.*已完成 1 段/);
  assert.equal(shortStatus[1], 3);
  assert.equal(omniCalls, shortCalls + 4);
  console.log(
    'PASS WAV splitting, streaming decode, overlap and interrupted segment retry',
  );
  await view('books');
  await ui('bookForm-name').fill('Sample');
  await ui('pages-start').fill('65');
  await ui('pages-printed').fill('57');
  await ui('pages-count').fill('6');
  assert.match(await ui('pageRange').textContent(), /65–70.*57–62/);
  for (const k of ['start', 'printed', 'count'])
    await ui('pages-' + k).fill('1');
  await ui('saveBook').click();
  await wait(() => state.books.length === 1);
  const pdf = await page.pdf({ pageRanges: '1' });
  await ui('pdf').setInputFiles({
    name: 'book.pdf',
    mimeType: 'application/pdf',
    buffer: pdf,
  });
  await wait(() => !!$('pdfChoice').value);
  await ui('parsePage').click();
  await wait(() => state.books.length === 2);
  await ui('parsePage').click();
  await wait(() => tasks.size === 0);
  assert.equal(pdfCalls, 1);
  const pageCheck = await run(async () => {
    const row = state.books.find((b) => b.courseId);
    const cost = (await allRecords('usage')).find((r) => r.task === '教材解析');
    return [
      row.text,
      row.verificationStatus,
      row.vocabulary,
      cost.httpStatus,
      cost.pageSaved,
      $('usageList').textContent.includes('教材已保存'),
    ];
  });
  assert.deepEqual(pageCheck, [
    'Listening · Sample\nSpeaking · Talk',
    'pending',
    'Sample\nWords',
    200,
    true,
    true,
  ]);
  console.log('PASS mock recording cache, local PDF.js and mock vision cache');
  const result = await run(async () => {
    const light = await makeBackup(false),
      full = await makeBackup(true);
    const json = await light.text(),
      pack = await readBackup(new File([full], 'test.zip'));
    const before = JSON.parse(json);
    const sealed = await sealBackup(light, localKeys.backup);
    let invalid = 0;
    try {
      await unlockBackup(
        sealed,
        await crypto.subtle.importKey('raw', randomBytes(32), 'PBKDF2', false, [
          'deriveKey',
        ]),
      );
    } catch {
      invalid++;
    }
    try {
      validateBackup({ schemaVersion: 2, data: {} });
    } catch {
      invalid++;
    }
    try {
      validateBackup({
        ...before,
        data: { ...before.data, lessons: [{ id: 'bad' }] },
      });
    } catch {
      invalid++;
    }
    if (
      invalid !== 3 ||
      (await (await unlockBackup(sealed, localKeys.backup)).text()) !== json
    )
      throw Error('validation / encryption failed');
    await restoreBackup(pack, true);
    await restoreBackup(pack);
    const after = JSON.parse(await (await makeBackup(false)).text());
    await cleanAudio(0, true);
    const songs = await allRecords('mp3');
    return [
      json.includes('test-secret'),
      JSON.stringify(before.data) === JSON.stringify(after.data),
      songs.filter((a) => a.blob).length,
      (await allRecords('lessons')).length,
      pack.data.files.filter((v) => v.blob).length,
    ];
  });
  assert.deepEqual(result, [false, true, 1, 3, 2]);
  await view('classroom');
  const sunday = await run(() => shift(today(), (7 - new Date().getDay()) % 7));
  await ui('classForm-date').fill(sunday);
  await ui('planAfterClass').click();
  assert.equal(await ui('dailyForm-days').inputValue(), '4');
  assert.match(await ui('planPreview').innerText(), /周一[\s\S]*周四/);
  await ui('vacationPlan').click();
  assert.equal(await ui('dailyForm-days').inputValue(), '1');
  await ui('regularPlan').click();
  assert.equal(await ui('voiceMode').inputValue(), 'fixed');
  await ui('ttsVoice').selectOption('Eric_v3.1');
  assert.equal(
    await run(() => forArticle(config(), null, 3).voice),
    'Eric_v3.1',
  );
  await ui('voiceMode').selectOption('random');
  await ui('ttsModel').selectOption('qwen-audio-3.1-tts-plus');
  assert.equal(await run(() => selectedVoices().includes('Eric_v3.1')), false);
  await ui('ttsModel').selectOption('qwen-audio-3.1-tts-flash');
  await ui('voiceSummary').click();
  await ui('clearVoices').click();
  await page.locator('#voicePool input[value="Eric_v3.1"]').check();
  await ui('generateDaily').click();
  await wait(() => $('toast').textContent.includes('勾选两种音色'));
  assert.equal(seriesPrompts.length, 0);
  await page.locator('#voicePool input[value="Abby_v3.1"]').check();
  assert.equal(await run(() => new Set(voicePreview.voices).size), 2);
  await ui('voicePreset').click();
  await ui('voiceSummary').click();
  const planned = await run(() => voicePreview.voices);
  assert.equal(new Set(planned).size, 4);
  assert.equal(await page.locator('#voiceSchedule div').count(), 4);
  assert.deepEqual(
    await run(() =>
      Array.from(
        { length: 8 },
        (_, i) =>
          forArticle({ ...config(), articles: 2 }, voicePreview.voices, i)
            .voice,
      ),
    ),
    planned.flatMap((v) => [v, v]),
  );
  await ui('previewContext').click();
  assert.ok((await ui('prompt').inputValue()).includes(planned[0]));
  await ui('generateDaily').click();
  await wait(() => $('toast').textContent.includes('503') && tasks.size === 0);
  assert.equal(await page.locator('#generated button').count(), 2);
  await ui('shuffleVoices').click();
  assert.notEqual(await run(() => voicePreview.voices[0]), planned[0]);
  await ui('generateDaily').click();
  await wait(() => state.lessons.length === 7 && tasks.size === 0);
  assert.equal(seriesPrompts.length, 5);
  assert.deepEqual(await run(() => voicePreview.voices), planned);
  assert.deepEqual(
    await run(() =>
      state.lessons
        .filter((l) => l.batch?.id === currentBatch)
        .sort((a, b) => a.batch.index - b.batch.index)
        .map((l) => l.voice),
    ),
    planned,
  );
  assert.ok(
    await run(() => document.documentElement.scrollWidth <= innerWidth),
  );
  assert.match(seriesPrompts[4], /第 4 天，共 4 天/);
  assert.match(seriesPrompts[4], /"lastStory": "Story number three\."/);
  assert.equal(await page.locator('#generated button').count(), 4);
  assert.equal(
    await run(
      () =>
        new Set(
          state.lessons
            .filter((l) => l.batch?.signature.includes('"days":4'))
            .map((l) => l.date),
        ).size,
    ),
    4,
  );
  console.log(
    'PASS classroom scheduling, holiday mode, four-day context and resume',
  );
  await ui('batchSpeech').click();
  await wait(
    () => tasks.size === 0 && $('batchStatus').textContent.includes('4 / 4'),
  );
  assert.equal(ttsCalls, 9);
  assert.deepEqual(spokenVoices.slice(-4), planned);
  await ui('batchSpeech').click();
  await wait(() => tasks.size === 0);
  assert.equal(ttsCalls, 9);
  assert.equal(
    await run(
      () =>
        state.lessons.filter((l) => l.audioId && l.title === 'Mock lesson')
          .length,
    ),
    4,
  );
  await page.locator('#generated button').first().click();
  assert.equal(await ui('voice').inputValue(), planned[0]);
  await view('home');
  await ui('quickFeedback').click();
  assert.equal(await run(() => document.activeElement.id), 'feedback');
  const choosing = page.waitForEvent('filechooser');
  await ui('uploadClass').click();
  const chooser = await choosing;
  assert.equal(await chooser.element().getAttribute('id'), 'recording');
  await chooser.setFiles([]);
  console.log('PASS mobile shortcuts, batch speech and local reuse');
  await run(async () => {
    await put('usage', { id: 'budget', date: today(), task: 'test', cost: 51 });
    await renderUsage();
    await atomic(['protection'], (s) => s('protection').delete('bailian'));
    await importText('Another day.');
    const existing = state.lessons.find((l) => l.text === 'Here we go.');
    await openLesson(existing);
    if (!source?.blob) throw Error('offline cache unavailable');
  });
  assert.equal(ttsCalls, 9);
  await run(() => navigator.serviceWorker.ready.then(() => true));
  assert.ok(
    await page.evaluate(async (secret) => {
      for (const name of await caches.keys()) {
        const cached = await caches.open(name);
        for (const req of await cached.keys()) {
          if (
            req.headers.has('authorization') ||
            new URL(req.url).origin !== location.origin ||
            req.url.includes('seed.json')
          )
            return false;
          if ((await (await cached.match(req)).text()).includes(secret))
            return false;
        }
      }
      return true;
    }, fixtureKey),
  );
  await browser.setOffline(true);
  await page.reload();
  await unlockLocal(page);
  await wait(() => state.lessons?.length === 8);
  assert.equal(await ui('voiceMode').inputValue(), 'random');
  assert.deepEqual(await run(() => selectedVoices()), [
    'Abby_v3.1',
    'Brian_v3.1',
    'Emily_v3.1',
    'Eric_v3.1',
  ]);
  assert.equal(
    await run(
      () => state.events.filter((e) => e.type === 'classroom_analysis').length,
    ),
    1,
  );
  assert.deepEqual(errors, []);
  console.log('PASS JSON/ZIP restore, merge, retention, offline reload');
} catch (e) {
  console.error(
    errors,
    await page
      ?.locator('#toast')
      .textContent()
      .catch(() => ''),
  );
  throw e;
} finally {
  await browser?.close();
  server.close();
  await rm(dir, { force: true, recursive: true, maxRetries: 3 });
}
