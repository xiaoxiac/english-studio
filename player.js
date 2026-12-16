'use strict';
const $ = (id) => document.getElementById(id),
  audio = $('audio'),
  preview = $('preview');
const header = document.querySelector('header');
new ResizeObserver(() => {
  document.documentElement.style.setProperty(
    '--header-height',
    header.offsetHeight + 'px',
  );
}).observe(header);
const questionAudio = document.createElement('audio');
questionAudio.controls = true;
questionAudio.preload = 'none';
questionAudio.setAttribute('playsinline', '');
questionAudio.setAttribute('aria-label', '问答朗读播放器');
let questionAudioURL;
function releaseQuestionAudio() {
  questionAudio.pause();
  questionAudio.removeAttribute('src');
  questionAudio.load();
  questionAudio.remove();
  if (questionAudioURL) URL.revokeObjectURL(questionAudioURL);
  questionAudioURL = null;
}
let rows = [],
  qs = [],
  qi = 0,
  mode = 'idle',
  segment = null,
  remain = 0,
  timer = null,
  generation = 0,
  source = null,
  objectUrl = null,
  previewUrl = null,
  expectedAudio = '',
  pendingMarks = null;
// Official English voices for Qwen Audio 3.1 Flash. Keep the API IDs intact.
const voiceInfo = new Map();
const multilingualNames = {
  longanlingxin: '龙安灵心',
  longanhuan: '龙安欢',
  longanfengyue: '龙安风悦',
  xunanchuan: '许南川',
};
for (const [accent, gender, names] of [
  ['美式', '女声', 'Abby Annie Ava Beth Betty Cally Cindy Donna'],
  ['美式', '男声', 'Andy Brian David'],
  ['英式', '女声', 'Emily Luna'],
  ['英式', '男声', 'Eric Luca'],
  ['多语种', '女声', 'longanlingxin longanhuan longanfengyue'],
  ['多语种', '男声', 'xunanchuan'],
]) {
  for (const name of names.split(' '))
    voiceInfo.set(name + '_v3.1', {
      accent,
      gender,
      name: multilingualNames[name] || name,
    });
}
const common = [...voiceInfo.keys()].filter(
  (v) => voiceInfo.get(v).accent === '多语种',
);
function voiceLabel(id) {
  const v = voiceInfo.get(id);
  return v ? v.name + ' · ' + v.accent + v.gender : id;
}
function voiceList(model = $('model'), voice = $('voice')) {
  let selected = voice.value;
  const vals = model.value.endsWith('flash') ? [...voiceInfo.keys()] : common;
  voice.replaceChildren(...vals.map((v) => new Option(voiceLabel(v), v)));
  if (vals.includes(selected)) voice.value = selected;
}
$('model').onchange = () => voiceList();
voiceList();
function status(s) {
  $('status').textContent = s;
}
status('可导入 MP3 或生成音频。');
function splitText(s) {
  s = s.trim();
  if (!s) return [];
  if (typeof Intl.Segmenter === 'function') {
    return Array.from(
      new Intl.Segmenter('en', { granularity: 'sentence' }).segment(s),
      (r) => r.segment.trim(),
    ).filter(Boolean);
  }
  return (
    s
      .match(/[^.!?]+[.!?]+["”']*|[^.!?]+$/g)
      ?.map((s) => s.trim())
      .filter(Boolean) || [s]
  );
}
function reset() {
  rows = splitText($('lesson').value).map((text) => ({
    text,
    start: null,
    end: null,
  }));
  pendingMarks = null;
  $('alignment').textContent = '';
  render();
}
function btn(label, fn) {
  const b = document.createElement('button');
  b.textContent = label;
  b.onclick = fn;
  return b;
}
const wordMeanings = new Map();
let wordHoverTimer;
onWordLookup();
function onWordLookup() {
  $('wordLookup').checked = false;
  $('wordLookup').addEventListener('change', render);
}
function renderSentenceWords(container, text) {
  if (!$('wordLookup').checked) {
    container.textContent = text;
    return;
  }
  const definition = document.createElement('span');
  definition.className = 'wordMeaning';
  definition.setAttribute('role', 'status');
  let selected = null;
  const lookup = async (word) => {
    clearTimeout(wordHoverTimer);
    selected = word;
    const key = word.toLowerCase();
    if (wordMeanings.has(key)) {
      definition.textContent = word + ' · ' + wordMeanings.get(key);
      return;
    }
    if (tasks.size) {
      definition.textContent = '请等当前请求完成后再查词';
      return;
    }
    definition.textContent = '正在查词…';
    const job = newTask();
    try {
      const { value } = await provider.chat({
        task: '英文查词',
        model: settings.tutor,
        signal: job.signal,
        prompt:
          '将这个英文单词或缩写解释成常用中文，最多三个义项。仅返回 JSON 对象 {"meaning":"中文词义"}。单词：' +
          word,
        validate: (value) => {
          check(filled(value?.meaning), '没有收到中文词义');
          return value.meaning.slice(0, 150);
        },
      });
      wordMeanings.set(key, value);
      if (selected === word) definition.textContent = word + ' · ' + value;
    } catch (error) {
      if (selected === word)
        definition.textContent = safeMessage(error.message);
    } finally {
      job.finish();
    }
  };
  for (const token of text.split(/([a-z]+(?:[’'-][a-z]+)*)/gi)) {
    if (!/^[a-z]/i.test(token)) {
      container.append(token);
      continue;
    }
    const button = btn(token, () => lookup(token));
    button.className = 'lookupWord';
    button.addEventListener('pointerenter', (event) => {
      if (event.pointerType === 'mouse')
        wordHoverTimer = setTimeout(() => lookup(token), 550);
    });
    button.addEventListener('pointerleave', () => clearTimeout(wordHoverTimer));
    container.append(button);
  }
  container.append(definition);
}
let segmentRow = null;
function updateSegmentControls() {
  for (const button of $('sentences').querySelectorAll(
    '[data-pause-sentence]',
  )) {
    const active =
      segmentRow === Number(button.dataset.pauseSentence) &&
      ['segment', 'gap', 'paused-segment'].includes(mode);
    button.disabled = !active;
    button.textContent =
      active &&
      (mode === 'paused-segment' || (mode === 'segment' && audio.paused))
        ? '继续'
        : '暂停';
  }
}
function toggleSegment(row) {
  if (row !== segmentRow) return;
  if (mode === 'paused-segment' || (mode === 'segment' && audio.paused)) {
    mode = 'segment';
    playing();
  } else if (mode === 'segment' || mode === 'gap') {
    clearTimeout(timer);
    generation++;
    if (mode === 'gap') audio.currentTime = segment.start;
    mode = 'paused-segment';
    audio.pause();
  }
  updateSegmentControls();
}
audio.addEventListener('play', () => {
  if (mode === 'paused-segment' && !audio.paused) {
    mode = 'segment';
    playing();
  }
  updateSegmentControls();
});
audio.addEventListener('pause', updateSegmentControls);
function render() {
  for (const id of ['lesson', 'raw', 'versions'])
    $(id).hidden = $('hide').checked;
  $('sentences').replaceChildren();
  rows.forEach((r, i) => {
    let d = document.createElement('div');
    d.className = 'sentence';
    let n = document.createElement('span');
    n.textContent = String(i + 1).padStart(2, '0');
    let content = document.createElement('div'),
      t = document.createElement('div');
    if ($('hide').checked) t.textContent = 'Sentence ' + (i + 1);
    else renderSentenceWords(t, r.text);
    let times = document.createElement('div');
    times.className = 'time';
    times.textContent =
      (r.start === null ? '—' : r.start.toFixed(2)) +
      ' – ' +
      (r.end === null ? '—' : r.end.toFixed(2)) +
      ' s';
    let c = document.createElement('div');
    c.className = 'controls';
    const pause = btn('暂停', () => toggleSegment(i));
    pause.dataset.pauseSentence = String(i);
    c.append(
      btn('▶ 播放', () => playSegment(i)),
      pause,
      btn('从头开始', () => playSegment(i)),
      btn('设起点', () => mark(i, 'start')),
      btn('设终点', () => mark(i, 'end')),
    );
    content.append(t, times, c);
    d.append(n, content);
    $('sentences').append(d);
  });
  updateSegmentControls();
}
function mark(i, k) {
  if (!source || !Number.isFinite(audio.duration)) {
    alert('请先加载音频');
    return;
  }
  rows[i][k] = audio.currentTime;
  rows[i][k + 'Manual'] = true;
  linkAudio().catch(showError);
  if (source.id)
    changeRecord('mp3', source.id, (a) => a && { ...a, timing: rows }).catch(
      showError,
    );
  try {
    writeEditor(
      markKey(),
      JSON.stringify(
        rows.map((r) => [
          r.startManual ? r.start : null,
          r.endManual ? r.end : null,
        ]),
      ),
    );
  } catch {
    $('alignment').textContent = '无法持久保存手动标记。';
  }
  render();
}
$('split').onclick = () => {
  stop();
  if (
    rows.map((r) => r.text).join('') !== splitText($('lesson').value).join('')
  )
    reset();
  else render();
};
$('hide').onchange = render;
function stop() {
  generation++;
  clearTimeout(timer);
  mode = 'idle';
  segment = null;
  segmentRow = null;
  audio.pause();
  updateSegmentControls();
  preview.pause();
  questionAudio.pause();
}
$('stop').onclick = stop;
function playing() {
  const token = generation;
  audio
    .play()
    .then(() => {
      if (mode !== 'segment' || token !== generation) return;
      function check() {
        if (token !== generation || mode !== 'segment' || audio.paused) return;
        if (audio.currentTime >= segment.end) finishSegment();
        else requestAnimationFrame(check);
      }
      check();
    })
    .catch(() => {
      if (token !== generation) return;
      mode = 'idle';
      alert('浏览器阻止自动播放，请再次点击播放。');
    });
}
function ready() {
  if (!source) {
    alert('请先导入或生成音频');
    return false;
  }
  return true;
}
function startWhole(n) {
  if (!ready()) return;
  stop();
  mode = 'whole';
  remain = n;
  audio.currentTime = 0;
  playing();
}
$('whole').onclick = () => startWhole(1);
$('twice').onclick = () => startWhole(2);
$('speed').onchange = () => (audio.playbackRate = Number($('speed').value));
function sentencePlaybackStart(index) {
  const current = rows[index];
  if (current.startManual || !source?.timed) return current.start;
  const previousEnd = rows[index - 1]?.end;
  const earliest = Number.isFinite(previousEnd)
    ? Math.min(current.start, previousEnd)
    : 0;
  return Math.max(0, earliest, current.start - 0.16);
}
function sentencePlaybackEnd(index, duration) {
  const current = rows[index];
  const end = Math.min(current.end, duration);
  if (current.endManual || !source?.timed) return end;
  const nextStart = rows[index + 1]?.start;
  // Count only the available gap. Leave room for the player's polling delay.
  const limit = Number.isFinite(nextStart) ? nextStart - 0.04 : duration;
  return Math.max(end, Math.min(end + 0.24, limit, duration));
}
function playSegment(i, referenceLast) {
  if (!ready()) return;
  if (!Number.isFinite(audio.duration) || !audio.duration) {
    $('alignment').textContent = '音频时长尚不可用，请等待加载完成或重新导入。';
    return;
  }
  const r = rows[i],
    last = referenceLast ?? i;
  const end = rows[last]?.end;
  if (
    r.start === null ||
    r.end === null ||
    r.end <= r.start ||
    !Number.isFinite(end) ||
    end > audio.duration + 0.1
  ) {
    alert('此句缺少有效时间戳，请手动设置起止点或生成带时间戳的音频。');
    return;
  }
  stop();
  mode = 'segment';
  segmentRow = i;
  segment = {
    start: sentencePlaybackStart(i),
    end: sentencePlaybackEnd(last, audio.duration),
  };
  remain = referenceLast === undefined ? Number($('repeat').value) : 1;
  audio.currentTime = segment.start;
  playing();
}
function finishSegment() {
  if (mode !== 'segment' || !segment) return;
  audio.pause();
  if (--remain <= 0) {
    mode = 'idle';
    updateSegmentControls();
    return;
  }
  mode = 'gap';
  updateSegmentControls();
  let token = generation;
  timer = setTimeout(() => {
    if (token !== generation) return;
    mode = 'segment';
    audio.currentTime = segment.start;
    playing();
  }, 650);
}
audio.addEventListener('timeupdate', () => {
  if (
    mode === 'segment' &&
    segment &&
    !audio.paused &&
    audio.currentTime >= segment.end
  )
    finishSegment();
});
audio.addEventListener('ended', () => {
  if (mode === 'segment') {
    finishSegment();
    return;
  }
  if (mode === 'whole' && --remain > 0) {
    let token = generation;
    timer = setTimeout(
      () => {
        if (token !== generation) return;
        audio.currentTime = 0;
        playing();
      },
      Number($('gap').value) * 1000,
    );
  } else mode = 'idle';
});
function markKey() {
  return (
    'studio.marks.' +
    JSON.stringify([
      source.name,
      source.blob?.size,
      source.blob?.lastModified,
      $('lesson').value.trim(),
    ])
  );
}
function highlight() {
  const index = rows.findIndex(
    (r) =>
      r.start != null &&
      r.end != null &&
      audio.currentTime >= r.start &&
      audio.currentTime < r.end,
  );
  const list = $('sentences');
  const old = list.querySelector('.current');
  const next = audio.ended ? null : list.children[index];
  if (old !== next) {
    old?.classList.remove('current');
    next?.classList.add('current');
  }
}
audio.addEventListener('timeupdate', highlight);
audio.addEventListener('seeked', highlight);
audio.addEventListener('ended', highlight);
audio.addEventListener('loadedmetadata', () => {
  if (!source) return;
  if (source.id)
    changeRecord(
      'mp3',
      source.id,
      (a) => a && { ...a, duration: audio.duration },
    ).catch(showError);
  const count = rows.filter((r) => r.start != null && r.end > r.start).length;
  $('alignment').textContent = source.timed
    ? '阿里云时间戳 · ' +
      count +
      ' / ' +
      rows.length +
      ' 句可播放。缺失的句子可手动标记。'
    : count
      ? '已恢复手动标记。'
      : '此音频没有时间戳，可手动标记或点击生成按钮重新合成。';
});
function setAudio(value, name, isBlob, retain = false, timing = null) {
  if (!retain) {
    if (timing?.length) rows = timing.map((r) => ({ ...r }));
    else reset();
  }
  stop();
  if (objectUrl) URL.revokeObjectURL(objectUrl);
  objectUrl = isBlob ? URL.createObjectURL(value) : null;
  source = { url: objectUrl || value, name, blob: isBlob ? value : null };
  audio.src = source.url;
  audio.playbackRate = Number($('speed').value);
  if (!retain && !timing)
    rows.forEach((r) => {
      r.startManual = r.endManual = false;
      r.start = null;
      r.end = null;
    });
  expectedAudio = name;
  $('alignment').textContent = '正在读取音频…';
  if (retain)
    for (const r of rows) {
      r.startManual = r.start != null;
      r.endManual = r.end != null;
    }
  else
    try {
      const saved = JSON.parse(readEditor(markKey()));
      if (saved?.length === rows.length)
        rows.forEach((r, i) => {
          for (const [j, k] of ['start', 'end'].entries()) {
            if (Number.isFinite(saved?.[i]?.[j])) {
              r[k] = saved[i][j];
              r[k + 'Manual'] = true;
            }
          }
        });
    } catch {}
  render();
}
$('file').onchange = () => {
  let f = $('file').files[0];
  if (!f) return;
  let retain = !!pendingMarks && pendingMarks.name === f.name;
  if (retain) rows = pendingMarks.rows;
  else if (pendingMarks) alert('文件名与课件记录不一致，未恢复时间标记。');
  pendingMarks = null;
  setAudio(f, f.name, true, retain);
  source.id = 'file-' + uid();
  cache(source.id, {
    blob: f,
    name: f.name,
    timing: rows,
    text: $('lesson').value,
    imported: true,
  }).catch(showError);
};

// API synthesis blocks can contain several sentences, or only part of one.
function letters(text) {
  return String(text ?? '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]/gu, '');
}
function sentenceTiming(text, blocks) {
  let cursor = 0;
  const rows = splitText(text).map((sentence) => {
    const from = cursor;
    cursor += letters(sentence).length;
    return { text: sentence, from, to: cursor, start: null, end: null };
  });
  const original = letters(text);
  const spans = [];
  let offset = 0;
  for (const block of blocks) {
    const words = [...block.words.values()].sort(
      (a, b) => a.begin_time - b.begin_time || a.end_time - b.end_time,
    );
    const spoken = words.map((w) => letters(w.text)).join('');
    const raw = block.text || (blocks.length === 1 ? text : '');
    const content =
      letters(raw) ||
      spoken ||
      (block === blocks.at(-1) ? original.slice(offset) : '');
    const base = original.indexOf(content, offset);
    if (!content || base < 0) continue;
    offset = base + content.length;
    const add = (from, to, w) => {
      if (to > from)
        spans.push({
          from: base + from,
          to: base + to,
          start: w.begin_time / 1000,
          end: w.end_time / 1000,
        });
    };
    // Prefer matching the actual words so punctuation and spaces need no timestamps.
    if (spoken === content) {
      let pos = 0;
      for (const w of words) {
        const end = pos + letters(w.text).length;
        add(pos, end, w);
        pos = end;
      }
    } else {
      // Normalized readings (numbers, abbreviations) may differ from the original.
      for (const w of words) {
        const a = w.begin_index,
          b = w.end_index;
        if (
          Number.isInteger(a) &&
          Number.isInteger(b) &&
          a >= 0 &&
          b > a &&
          b <= raw.length
        )
          add(
            letters(raw.slice(0, a)).length,
            letters(raw.slice(0, b)).length,
            w,
          );
      }
    }
    // A whole block is usable only when its boundaries match sentence boundaries.
    if (
      words.length &&
      rows.some((r) => r.from === base) &&
      rows.some((r) => r.to === offset)
    ) {
      spans.push({
        from: base,
        to: offset,
        start: words[0].begin_time / 1000,
        end: words.at(-1).end_time / 1000,
      });
    }
  }
  let previous = 0;
  return rows.map(({ text, from, to }) => {
    const first = spans.find((w) => w.from === from && w.to <= to);
    const last = spans.findLast((w) => w.to === to && w.from >= from);
    if (!first || !last || first.start < previous || last.end <= first.start)
      return { text, start: null, end: null };
    previous = last.end;
    return { text, start: first.start, end: last.end };
  });
}
// DashScope sends one JSON data line per event, independent of network chunk boundaries.
async function readSpeech(response, text, entry) {
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  const chunks = [],
    sentences = new Map();
  let buffer = '',
    finished = false,
    index = 0;
  function consume(line) {
    if (!line.startsWith('data:')) return;
    const data = line.slice(5).trim();
    if (!data || data === '[DONE]') return;
    const event = JSON.parse(data);
    entry.usage = event.usage || entry.usage;
    entry.requestId = event.request_id || entry.requestId;
    const out = event.output;
    if (!out || event.code) throw Error('语音合成失败，请核对模型权限和参数');
    if (out.type?.startsWith('sentence-')) {
      index = out.sentence?.index ?? index;
      if (!sentences.has(index))
        sentences.set(index, { text: '', words: new Map() });
      const row = sentences.get(index);
      if (out.original_text?.trim()) row.text = out.original_text.trim();
      for (const word of out.sentence?.words || []) {
        const { begin_time: a, end_time: b } = word;
        if (!Number.isFinite(a) || !Number.isFinite(b) || a < 0 || b <= a)
          continue;
        // Some events repeat the words already received.
        row.words.set(
          JSON.stringify([a, b, word.text, word.begin_index]),
          word,
        );
      }
      if (out.type === 'sentence-synthesis' && out.audio?.data) {
        chunks.push(
          Uint8Array.from(atob(out.audio.data), (c) => c.charCodeAt(0)),
        );
      }
      if (out.type === 'sentence-end') {
        status('已合成 ' + sentences.size + ' 段…');
        index++;
      }
    }
    finished = out.finish_reason === 'stop';
  }
  try {
    while (!finished) {
      const { value, done } = await reader.read();
      buffer += value || '';
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop();
      for (const line of lines) {
        consume(line);
        if (finished) break;
      }
      if (done) {
        if (!finished) consume(buffer);
        break;
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  if (!finished || !chunks.length)
    throw Error('音频流未完整返回，未覆盖原音频。');
  const blocks = [...sentences.values()];
  const timing = sentenceTiming(text, blocks);
  const wordBlocks = blocks.map((b) => ({
    text: b.text,
    words: [...b.words.values()],
  }));
  return { blob: new Blob(chunks, { type: 'audio/mpeg' }), timing, wordBlocks };
}
function timingMatchesText(item) {
  const lines = splitText($('lesson').value);
  return (
    lines.length === item.timing?.length &&
    lines.every((line, i) => line === item.timing[i].text)
  );
}
let restoreVersion = 0;
function completeTiming(item) {
  return (
    timingMatchesText(item) &&
    item.timing?.length &&
    item.timing.every((r) => r.start !== null && r.end > r.start)
  );
}
async function callTTS(kind) {
  if (tasks.size) return notify('请先等待当前任务完成');
  const job = newTask();
  if (kind === 'whole') {
    clearTimeout(delay);
    restoreVersion++;
  }
  let controls = [$('probe'), $('sample'), $('generate')];
  controls.forEach((b) => (b.disabled = true));
  try {
    const isProbe = kind === 'probe';
    let text =
      kind === 'whole'
        ? $('lesson').value.trim()
        : 'Hello! What a beautiful day.';
    if (!text) throw Error('文章为空');
    if (kind === 'whole' && active.id && active.text !== $('lesson').value) {
      if (!confirm('将使用修改后的原文合成，是否确认并保存？')) return;
      await saveHistory();
    }
    const payload = requestBody(text, kind === 'whole'),
      before = source;
    const qaInputs =
      kind === 'whole' ? [$('questions').value, $('speaking').value] : null;
    const stillCurrent = () =>
      requestBody($('lesson').value.trim(), true) === payload &&
      qaInputs.every(
        (value, i) => value === $(i ? 'speaking' : 'questions').value,
      );
    if (!isProbe) {
      const cached = await cache(payload).catch(() => null);
      if (!matches(kind, payload, before)) return;
      if (
        cached &&
        (kind === 'sample' ||
          completeTiming(cached) ||
          !confirm(
            '缓存音频缺少逐句时间戳。是否重新合成？可能产生费用。取消即可使用现有音频。',
          ))
      ) {
        attach(kind, cached);
        status('已加载本地缓存。');
        if (qaInputs)
          await prepareQuestionAudio(qaInputs, stillCurrent, job.signal);
        return;
      }
    }
    const url = endpoint();
    status('正在请求阿里…');
    const respProbe = isProbe
      ? await request(url, payload, job.signal, true, true)
      : null;
    if (isProbe) {
      status(
        '浏览器能够读取该测试响应（HTTP ' +
          respProbe.status +
          '）。无有效密钥的探测不能保证正式调用或音频下载也能通过。',
      );
      return;
    }
    const {
      item,
      remote,
      message: initial,
    } = await synthesize({
      url,
      payload,
      text,
      kind,
      signal: job.signal,
    });
    let message = initial;
    if (kind === 'whole' && !completeTiming(item))
      message += ' 缺少完整时间戳，可换用支持时间戳的音色或手动标记。';
    if (matches(kind, payload, before)) {
      attach(kind, item, remote);
      status(message);
      if (qaInputs)
        await prepareQuestionAudio(qaInputs, stillCurrent, job.signal);
    } else status(message + ' 内容或设置已改变，未替换播放器。');
  } catch (e) {
    status(safeMessage(e.message));
    showError(e);
  } finally {
    job.finish();
    controls.forEach((b) => (b.disabled = false));
  }
}
$('probe').onclick = () => callTTS('probe');
$('sample').onclick = () => callTTS('sample');
$('generate').onclick = () => callTTS('whole');
function dl(blob, name) {
  let u = URL.createObjectURL(blob),
    a = document.createElement('a');
  a.href = u;
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(u), 30000);
}
$('download').onclick = async () => {
  if (!ready()) return;
  if (source.blob) {
    dl(source.blob, source.name);
    return;
  }
  try {
    let r = await fetch(source.url, { credentials: 'omit' });
    if (!r.ok) throw Error();
    dl(await r.blob(), source.name);
  } catch (e) {
    alert('跨域限制阻止下载。可在浏览器中打开音频后使用系统保存。');
    window.open(source.url, '_blank', 'noopener,noreferrer');
  }
};
function questionRows(text) {
  return text
    .split('\n')
    .map((line) => {
      const [q, a, ...follow] = line.split('|').map((part) => part.trim());
      return { q, a, follow: follow.join(' | ') };
    })
    .filter((row) => row.q);
}
function updateQuestions() {
  qs = questionRows($('questions').value);
  qi = 0;
  renderQ();
}
// Require a literal, unique match in the article. Open-ended answers may
// have no matching passage, so they use their own cached read-aloud.
function answerReference(answer) {
  if (!answer || !source || !timingMatchesText({ timing: rows })) return;
  const words = (text) =>
    text
      .toLowerCase()
      .replace(/’/g, "'")
      .match(/[a-z0-9]+(?:'[a-z]+)?/g) || [];
  const target = words(answer);
  if (target.length < 2) return;
  const tokens = rows.flatMap((row, index) =>
    words(row.text).map((text) => ({ text, index })),
  );
  const matches = [];
  for (let i = 0; i <= tokens.length - target.length; i++) {
    if (target.every((word, j) => word === tokens[i + j].text)) matches.push(i);
  }
  if (matches.length !== 1) return;
  const index = tokens[matches[0]].index;
  const last = tokens[matches[0] + target.length - 1].index;
  if (
    !rows
      .slice(index, last + 1)
      .every((r) => Number.isFinite(r.start) && r.end > r.start)
  )
    return;
  return { index, last };
}
async function playSavedSpeech(text, button) {
  const payload = requestBody(text, true);
  const current = generation;
  const item = await cache(payload);
  if (
    current !== generation ||
    payload !== requestBody(text, true) ||
    !localKeys ||
    remainingTime() <= 0
  )
    return;
  if (!item) return notify('请先点「生成整篇音频和时间戳」补齐问答音频');
  if (!button.isConnected) return;
  stop();
  releaseQuestionAudio();
  questionAudioURL = URL.createObjectURL(item.blob);
  questionAudio.src = questionAudioURL;
  button.after(questionAudio);
  await questionAudio
    .play()
    .catch(() => notify('请点题目下方的播放器开始播放'));
}
function soundButton(label, text) {
  return btn(label, (event) =>
    playSavedSpeech(text, event.currentTarget).catch(showError),
  );
}
function answerDetails(answer) {
  const details = document.createElement('details');
  const heading = document.createElement('summary');
  heading.textContent = '参考答案';
  const text = document.createElement('p');
  text.textContent = answer || '无参考答案';
  details.append(heading, text);
  if (answer)
    details.append(
      btn('播放参考音频', (event) => {
        const ref = answerReference(answer);
        if (ref) playSegment(ref.index, ref.last);
        else playSavedSpeech(answer, event.currentTarget).catch(showError);
      }),
    );
  return details;
}
async function prepareQuestionAudio(inputs, stillCurrent, signal) {
  if (!stillCurrent()) return;
  const texts = new Set();
  for (const input of inputs) {
    for (const row of questionRows(input)) {
      texts.add(row.q);
      if (row.follow) texts.add(row.follow);
      if (row.a && !answerReference(row.a)) texts.add(row.a);
    }
  }
  if (!texts.size) return;
  const needed = [];
  for (const text of texts) {
    const payload = requestBody(text, true);
    if (!(await cache(payload))) needed.push({ text, payload });
  }
  if (!stillCurrent()) return;
  for (const [index, clip] of needed.entries()) {
    signal.throwIfAborted();
    if (!stillCurrent()) return;
    status('正在合成问答音频 ' + (index + 1) + ' / ' + needed.length + '…');
    const result = await synthesize({
      ...clip,
      url: endpoint(),
      kind: 'qa',
      signal,
    });
    check(await cache(clip.payload), result.message);
  }
  status(
    needed.length ? '整篇与问答音频已就绪。' : '已加载缓存，问答音频已就绪。',
  );
}
function renderQ() {
  let q = qs[qi],
    d = $('qa');
  if (d.contains(questionAudio)) releaseQuestionAudio();
  d.replaceChildren();
  $('prevQ').disabled = qi <= 0;
  $('nextQ').disabled = qi >= qs.length - 1;
  if (!q) return;
  let p = document.createElement('p');
  p.className = 'muted';
  p.textContent = 'Question ' + (qi + 1) + ' / ' + qs.length;
  let question = document.createElement('h2');
  question.textContent = q.q;
  d.append(p, question, soundButton('朗读问题', q.q));
  if (q.follow) {
    const follow = document.createElement('p');
    follow.textContent = q.follow;
    d.append(follow, soundButton('朗读追问', q.follow));
  }
  d.append(answerDetails(q.a));
}
$('updateQ').onclick = updateQuestions;
$('prevQ').onclick = () => {
  qi--;
  renderQ();
};
$('nextQ').onclick = () => {
  qi++;
  renderQ();
};
updateQuestions();

function requestBody(text, timed = false, preset = null) {
  const options = preset || {
    model: $('model').value,
    voice: $('voice').value,
    rate: $('rate').value,
    instruction: $('instruction').value,
  };
  return synthesisBody(text, timed, options);
}
function synthesisBody(text, timed, options) {
  return JSON.stringify({
    model: options.model,
    input: {
      text,
      ...((options.instruction || '').trim()
        ? { instruction: (options.instruction || '').trim() }
        : {}),
      voice: options.voice,
      format: 'mp3',
      sample_rate: 24000,
      rate: Number(options.rate),
      ...(timed ? { word_timestamp_enabled: true } : {}),
    },
  });
}

const fields = [
  'instruction',
  'model',
  'voice',
  'rate',
  'lesson',
  'questions',
  'speaking',
];
function saveDraft() {
  try {
    writeEditor(
      'studio.draft',
      JSON.stringify(Object.fromEntries(fields.map((id) => [id, $(id).value]))),
    );
  } catch {
    $('notice').textContent = '浏览器无法保存课件。';
  }
}

function restoreDraft() {
  try {
    const draft = JSON.parse(readEditor('studio.draft'));
    for (const id of fields)
      if (typeof draft?.[id] === 'string') {
        $(id).value = draft[id];
        if (id === 'model') {
          if (!$(id).value) $(id).selectedIndex = 0;
          voiceList();
        }
      }
  } catch {}
  reset();
  updateQuestions();
  restoreAudio();
}

function matches(kind, payload, before) {
  return (
    (kind === 'sample' || before === source) &&
    payload ===
      requestBody(
        kind === 'sample'
          ? 'Hello! What a beautiful day.'
          : $('lesson').value.trim(),
        kind === 'whole',
      )
  );
}
function attach(kind, { blob, name, timing, wordBlocks, id }, remote) {
  if (kind === 'sample') {
    stop();
    if (previewUrl) URL.revokeObjectURL(previewUrl);
    previewUrl = blob ? URL.createObjectURL(blob) : null;
    preview.src = previewUrl || remote;
    preview.hidden = false;
    preview.play().catch(() => notify('请点试听播放器开始播放'));
  } else if (source?.name !== name) {
    if (timing && !timingMatchesText({ timing })) {
      timing = wordBlocks?.length
        ? sentenceTiming($('lesson').value.trim(), wordBlocks)
        : null;
    }
    const retain = pendingMarks?.name === name;
    if (retain) rows = pendingMarks.rows;
    pendingMarks = null;
    setAudio(blob || remote, name, !!blob, retain, timing);
    source.timed = !!timing?.length;
    source.generated = true;
    source.id = id || requestBody($('lesson').value.trim(), true);
  }
}
async function restoreAudio() {
  const text = $('lesson').value.trim(),
    payload = requestBody(text, true);
  if (!text || source) return;
  const version = ++restoreVersion;
  const item =
    (await cache(payload).catch(() => null)) ||
    (await cache(requestBody(text)).catch(() => null));
  if (version === restoreVersion && item && matches('whole', payload, null)) {
    attach('whole', item);
    status(
      completeTiming(item)
        ? '已恢复本地音频和时间戳。'
        : '缓存音频缺少完整时间戳。点击生成按钮可重新合成（可能计费）。',
    );
  }
}
let delay;
function changed(id) {
  saveDraft();
  if (id === 'speaking') oral();
  if (id === 'questions') updateQuestions();
  if (id === 'questions' || id === 'speaking') return;
  releaseQuestionAudio();
  if (id === 'lesson' || source?.generated) {
    stop();
    audio.removeAttribute('src');
    audio.load();
    source = null;
    expectedAudio = '';
    reset();
  }
  status(source ? '已保留导入音频。' : '没有可用音频时，请点击生成整篇音频。');
  clearTimeout(delay);
  delay = setTimeout(restoreAudio, 200);
}
for (const id of fields)
  $(id).addEventListener($(id).tagName === 'SELECT' ? 'change' : 'input', () =>
    changed(id),
  );

for (const [button, target] of Object.entries({
  all: null,
  paste: 'lesson',
  pasteQ: 'questions',
  pasteS: 'speaking',
})) {
  $(button).onclick = async () => {
    let raw;
    try {
      raw = await navigator.clipboard.readText();
    } catch {
      const box = $('manual');
      box.hidden = false;
      box.focus();
      box.onpaste = (e) => {
        e.preventDefault();
        box.hidden = true;
        applyPaste(e.clipboardData.getData('text/plain'));
      };
      return;
    }
    $('manual').hidden = true;
    applyPaste(raw);
  };
  function applyPaste(raw) {
    if (!raw?.trim()) return;
    if (!target && /^\s*(?:```(?:json)?\s*)?\{/i.test(raw)) {
      importText(raw).catch(showError);
      return;
    }
    const parts = target ? { [target]: raw.trim() } : sections(raw);
    if (parts.answers) {
      try {
        parts.questions = withAnswers(
          parts.questions || $('questions').value,
          parts.answers,
        );
      } catch {
        $('answers').value = parts.answers;
        notify('答案数量不一致，已放入编辑区');
      }
      delete parts.answers;
    }
    if (parts.lesson) {
      startImported(raw);
    }

    for (const [id, value] of Object.entries(parts)) {
      if ($(id).value !== value) {
        $(id).value = value;
        changed(id);
      }
    }
    const names = Object.keys(parts).map(
      (id) => ({ lesson: '原文', questions: '问题', speaking: '口语' })[id],
    );
    if (parts.lesson) saveHistory().catch(showError);
    $('notice').textContent = names.length
      ? '已导入 ' + names.join('、')
      : '未识别标题，请使用各区的粘贴按钮。';
  }
}
function safeAudioURL(raw) {
  const url = new URL(raw);
  check(
    ['https:', 'http:'].includes(url.protocol) &&
      url.hostname.endsWith('.aliyuncs.com') &&
      !url.username &&
      !url.password &&
      !url.port,
    '返回的音频地址不是预期的阿里云域名',
  );
  url.protocol = 'https:';
  return url.href;
}
async function synthesize({ url, payload, text, kind, signal }) {
  let blob, remote, timing, wordBlocks;
  await metered(
    {
      model: JSON.parse(payload).model,
      task:
        kind === 'qa' ? '问答朗读' : kind === 'whole' ? '整篇朗读' : '音色试听',
      characters: [...text].length,
    },
    signal,
    async (entry) => {
      const resp = await request(url, payload, signal, kind !== 'sample');
      entry.requestId = resp.headers.get('x-request-id');
      if (
        !resp.ok ||
        kind === 'sample' ||
        resp.headers.get('content-type')?.includes('application/json')
      ) {
        const result = await resp.json();
        entry.usage = result.usage;
        entry.requestId = result.request_id || entry.requestId;
        if (!resp.ok || !result.output?.audio?.url || kind !== 'sample')
          throw Error(
            '语音合成 HTTP ' + resp.status + '，请核对模型、音色与权限',
          );
        remote = safeAudioURL(result.output.audio.url);
        try {
          const f = await fetch(remote, {
            credentials: 'omit',
            redirect: 'error',
            cache: 'no-store',
            signal: signal,
          });
          if (f.ok) blob = await f.blob();
        } catch {
          signal.throwIfAborted();
        }
      } else {
        ({ blob, timing, wordBlocks } = await readSpeech(resp, text, entry));
      }
      entry.seconds = timing?.at(-1)?.end;
    },
  );
  const item = {
    id: payload,
    timing,
    wordBlocks,
    blob: blob?.size ? blob : null,
    name:
      'English_' + JSON.parse(payload).input.voice + '_' + Date.now() + '.mp3',
  };
  let message = '音频下载受限，仅可尝试在线播放，未缓存。';
  if (item.blob) {
    try {
      await cache(payload, item);
      message = '音频已保存在本地浏览器。';
    } catch {
      message = '浏览器无法保存音频，请手动下载。';
    }
  }

  return { item, remote, message };
}
