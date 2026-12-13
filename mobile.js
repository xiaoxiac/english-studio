'use strict';
on('quickFeedback', () => {
  $('feedback').closest('section').scrollIntoView();
  $('feedback').focus({ preventScroll: true });
});
on('uploadClass', () => {
  view('classroom');
  $('selectedClass').textContent =
    '课堂日期 ' + $('classForm-date').value + ' · 可在上方修改日期与教材';
  $('recording').closest('section').scrollIntoView();
  $('recording').click();
});
on(
  'classForm',
  (event) => {
    if (event.target.id !== 'classForm-date') return;
    $('selectedClass').textContent = '课堂日期 ' + $('classForm-date').value;
  },
  'input',
);
on(
  'recording',
  () => {
    const f = $('recording').files[0];
    $('recordStatus').textContent = f
      ? f.name +
        ' · ' +
        (f.size / 1048576).toFixed(1) +
        ' MB · 确认日期及授权后再开始分析'
      : '';
  },
  'change',
);
on('todayLesson', async () => {
  const lesson = state.lessons.find((l) => l.date === today());
  if (!lesson) {
    view('daily');
    notify('今天还没有课件，可以生成或在听说页导入');
    return;
  }
  await openLesson(lesson);
  $('audio').closest('section').scrollIntoView();
});
function updateToday() {
  const current = state.lessons.find((l) => l.date === today());
  $('todayTitle').textContent = current?.title || '今天，听个好故事';
  $('day').textContent = today().replaceAll('-', '   /   ');
}
let currentBatch;
function displayBatch(batchId) {
  currentBatch = batchId;
  const list = state.lessons
    .filter((l) => l.batch?.id === batchId)
    .sort((a, b) => a.batch.index - b.batch.index);
  $('generated').replaceChildren(...list.map(lessonButton));
  $('batchTools').hidden = !list.length;
}
on('batchSpeech', () =>
  run(async (signal) => {
    const list = state.lessons
      .filter((l) => l.batch?.id === currentBatch)
      .sort((a, b) => a.batch.index - b.batch.index);
    check(list.length, '请先生成课件');
    if (
      !confirm(
        '已核对这 ' + list.length + ' 篇原文？缺少的音频将调用付费语音合成。',
      )
    )
      return;
    $('generateDaily').disabled = true;
    let done = 0;
    try {
      for (const lesson of list) {
        signal.throwIfAborted();
        $('progress').textContent =
          '合成 ' + (done + 1) + ' / ' + list.length + ' · ' + lesson.date;
        const text = lesson.text.trim();
        const payload = requestBody(text, true, lesson);
        const local =
          lesson.audioId &&
          (await localAttachment('mp3', lesson.audioId, signal));
        if (!local?.blob) {
          let item = await cache(payload);
          if (!item) {
            const result = await synthesize({
              url: endpoint(),
              payload,
              text,
              kind: 'whole',
              signal,
            });
            item = await cache(payload);
            check(item?.blob, result.message);
          }
          signal.throwIfAborted();
          await changeRecord('lessons', lesson.id, (old) =>
            old && old.text === lesson.text
              ? {
                  ...old,
                  audioId: payload,
                  audioName: item.name,
                  rows: item.timing,
                }
              : null,
          );
        }
        done++;
      }
    } finally {
      $('generateDaily').disabled = false;
      $('batchStatus').textContent =
        '已处理 ' +
        done +
        ' / ' +
        list.length +
        ' 篇' +
        (done < list.length ? '，可继续合成' : '，可离线播放');
      await refresh();
      displayBatch(currentBatch);
    }
  }),
);
document.addEventListener('visibilitychange', () => {
  if (document.hidden || !state.lessons) return;
  if ($('feedbackDate').value === lastDay) $('feedbackDate').value = today();
  if ($('classForm-date').value === lastDay)
    $('classForm-date').value = today();
  if ($('planClassDate').value === lastDay) $('planClassDate').value = today();
  if ($('dailyForm-date').value === lastDay && lastDay !== today()) {
    $('dailyForm-date').value = today();
    showPlan();
  }
  lastDay = today();
  updateToday();
});
let lastDay = today();

// Decode only a requested interval. Already analysed ranges require no PCM buffer.
async function streamingParts(file, signal) {
  const { Input, ALL_FORMATS, BlobSource, AudioBufferSink } = await import(
    './vendor/mediabunny.min.mjs'
  );
  const input = new Input({
    formats: ALL_FORMATS,
    source: new BlobSource(file),
  });
  try {
    const track = await input.getPrimaryAudioTrack();
    check(track && (await track.canDecode()), '当前浏览器不支持分段解码');
    const sink = new AudioBufferSink(track);
    const first = await track.getFirstTimestamp(),
      duration = (await track.computeDuration()) - first;
    check(Number.isFinite(duration) && duration > 0, '无法获取时长');
    const parts = [];
    for (let start = 0; start < duration; start += 207) {
      const end = Math.min(duration, start + 210);
      parts.push({
        start,
        end,
        format: 'wav',
        get: async () => {
          const mono = new Float32Array(Math.floor((end - start) * 16000));
          let frames = 0;
          for await (const { buffer, timestamp } of sink.buffers(
            first + start,
            first + end,
          )) {
            signal.throwIfAborted();
            const offset = Math.round((timestamp - first - start) * 16000);
            const scale = buffer.sampleRate / 16000;
            const planes = Array.from(
              { length: buffer.numberOfChannels },
              (_, i) => buffer.getChannelData(i),
            );
            for (
              let j = Math.max(0, -offset);
              j < buffer.length / scale && j + offset < mono.length;
              j++
            ) {
              const a = Math.floor(j * scale),
                b = Math.min(
                  buffer.length,
                  Math.max(a + 1, Math.floor((j + 1) * scale)),
                );
              let sum = 0;
              for (const plane of planes)
                for (let k = a; k < b; k++) sum += plane[k];
              mono[offset + j] = sum / planes.length / (b - a);
              frames++;
            }
          }
          check(frames > 0, '该分段解码失败，请尝试兼容模式');
          return wavChunk(
            { numberOfChannels: 1, getChannelData: () => mono },
            0,
            end - start,
          );
        },
      });
      if (end === duration) break;
    }
    return { parts, close: () => input.dispose() };
  } catch (e) {
    input.dispose();
    throw e;
  }
}
async function recordingParts(file, signal) {
  const direct = file.size < 7200000 && /\.(aac|wav|mp3)$/i.test(file.name);
  if (!direct && !$('audioOptions-compat').checked) {
    try {
      const result = await streamingParts(file, signal);
      $('recordStatus').textContent =
        '按需解码 · ' + result.parts.length + ' 段 · 已完成的分段会自动跳过';
      return result;
    } catch {
      signal.throwIfAborted();
    }
  }
  $('recordStatus').textContent =
    '兼容模式 · 将在本机解码录音，请保持页面在前台';
  return {
    parts: await audioParts(file, await file.arrayBuffer()),
    close: () => {},
  };
}
