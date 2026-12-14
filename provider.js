'use strict';
const defaults = {
  daily: 'qwen4-max',
  omni: 'qwen3.8-omni-flash',
  alternative: 'qwen3.5-omni-plus',
  vision: 'qwen3.7-plus',
  tutor: 'qwen4-max',
  synthesis: 'qwen4-max',
  days: 30,
  prices: '{}',
  params: '{"enable_thinking":false,"max_tokens":6000}',
  budget: 50,
  bookBudget: 10,
};
let settings = { ...defaults };
function endpoint(chat = false) {
  const root = checkWorkspace(access.ready().workspace);
  return (
    root +
    (chat
      ? '/compatible-mode/v1/chat/completions'
      : '/api/v1/services/audio/tts/SpeechSynthesizer')
  );
}
const tasks = new Set();
function newTask() {
  const ctrl = new AbortController();
  tasks.add(ctrl);
  taskState();
  $('cancelJob').hidden = false;
  ctrl.finish = () => {
    tasks.delete(ctrl);
    taskState();
    $('cancelJob').hidden = !tasks.size;
  };
  return ctrl;
}
function estimate(model, units) {
  const price =
    JSON.parse(settings.prices)[model] ??
    (model === 'qwen3.7-plus' ? { input: 2, output: 8 } : null);
  if (!price) return null;
  if (units.characters != null && price.characters != null)
    return (units.characters * price.characters) / 10000;
  if (
    units.input == null ||
    units.output == null ||
    price.input == null ||
    price.output == null
  )
    return null;
  return (units.input * price.input + units.output * price.output) / 1e6;
}
const sumCost = (rows) =>
  rows.reduce((sum, r) => sum + (Number(r.cost) || 0), 0);
function totals(rows, date) {
  const monthly = rows.filter((r) => r.date.startsWith(date.slice(0, 7)));
  return {
    month: monthly.filter((r) => r.task !== '教材解析'),
    day: monthly.filter((r) => r.date === date),
    books: monthly.filter((r) => r.task === '教材解析'),
  };
}
const acknowledged = new WeakSet();
let inFlight = false;
async function metered(info, signal, execute, prepare) {
  check(!inFlight, '有 API 请求进行中，请稍候再试');
  inFlight = true;
  const entry = {
    id: uid(),
    date: today(),
    createdAt: now(),
    ...info,
    success: false,
  };
  try {
    const { month, books } = totals(await allRecords('usage'), entry.date);
    const spent = sumCost(month) + sumCost(books),
      limit = settings.budget;
    const forecast = estimate(info.model, {
      input: info.estimatedInput,
      output: info.estimatedOutput,
      characters: info.characters,
    });
    if (info.task === '教材解析') {
      check(
        sumCost(books) < settings.bookBudget && spent < limit,
        '教材或合计预算已达上限，暂停解析',
      );
    }
    const warning = [35, 40, 45, 50, limit].find(
      (t) => spent < t && spent + (forecast || 0) >= t,
    );
    if (
      info.task !== '教材解析' &&
      (warning ||
        spent >= limit ||
        (!acknowledged.has(signal) &&
          (forecast === null ||
            [...month, ...books].some((r) => r.cost == null))))
    ) {
      check(
        confirm(
          info.task +
            ' · 本月已知约 ¥' +
            spent.toFixed(2) +
            '，预算 ¥' +
            limit +
            '。' +
            (warning ? '将触及 ¥' + warning + '。' : '') +
            (forecast === null
              ? '未配置单价，无法预估。'
              : '本次预估 ¥' + forecast.toFixed(3) + '。') +
            '未知费用可能导致超支，仍继续？',
        ),
        '已取消付费调用',
      );
      acknowledged.add(signal);
    }
    signal.throwIfAborted();
    // Ask about the budget before transferring personal recordings. Failed
    // uploads must not appear as model calls.
    if (prepare) await prepare();
    signal.throwIfAborted();
    try {
      const result = await execute(entry);
      entry.success = true;
      return { result, entry };
    } finally {
      const u = entry.usage;
      entry.input = u?.prompt_tokens ?? u?.input_tokens ?? null;
      entry.output = u?.completion_tokens ?? u?.output_tokens ?? null;
      entry.characters = u?.characters ?? entry.characters;
      entry.cost = estimate(entry.model, entry);
      await put('usage', entry);
      await renderUsage();
    }
  } finally {
    inFlight = false;
  }
}
async function request(
  url,
  body,
  signal,
  sse = false,
  probe = false,
  { audioSize = 0, uploadConfig } = {},
) {
  check(
    url === endpoint(true) || url === endpoint(),
    '禁止向非当前业务空间发送凭据',
  );
  const key = probe
    ? 'invalid-cors-test-key'
    : await access.token(signal, uploadConfig);
  check(url === endpoint(true) || url === endpoint(), '业务空间已更改，请重试');
  if (navigator.onLine === false) throw Error('设备当前离线，请联网后再试');
  try {
    return await fetch(url, {
      method: 'POST',
      credentials: 'omit',
      cache: 'no-store',
      referrerPolicy: 'no-referrer',
      redirect: 'error',
      signal,
      headers: {
        Authorization: 'Bearer ' + key,
        'Content-Type': 'application/json',
        ...(sse ? { 'X-DashScope-SSE': 'enable' } : {}),
        ...(uploadConfig ? { 'X-DashScope-OssResourceResolve': 'enable' } : {}),
      },
      body,
    });
  } catch (error) {
    signal?.throwIfAborted();
    if (error.name === 'AbortError') throw error;
    if (probe)
      throw Error(
        '未收到可读取的百炼响应。请检查网络、业务空间地址和浏览器跨域限制',
      );
    if (uploadConfig)
      throw Error('整段分析未收到响应，可能已计费。请检查 VPN、代理和网络');
    const label = audioSize
      ? '音频请求（编码后约 ' + (audioSize / 1e6).toFixed(2) + ' MB）'
      : '百炼请求';
    throw Error(
      label +
        '未取得 HTTP 响应，无法确认是否计费。' +
        (audioSize
          ? '请先检测百炼连接' +
            (audioSize > 3100000 ? '，再尝试短段上传' : '，或换网络后重试')
          : '请检查网络或跨域限制'),
    );
  }
}
async function readChat(response, entry, signal) {
  try {
    return await readChatBody(response, entry);
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof TypeError || error.name === 'NetworkError')
      throw Error(
        '已收到百炼响应，但读取结果时连接中断，可能已计费。请保持前台并检查网络',
      );
    if (error instanceof SyntaxError)
      throw Error('百炼返回的数据无法解析，可能已计费。请检查连接和模型设置');
    throw error;
  }
}
function checkOutputLength(choice) {
  check(
    choice?.finish_reason !== 'length',
    '模型输出达到上限，结果不完整。请调高输出上限或改用分段备用模式',
  );
}
async function readChatBody(response, entry) {
  if (entry.task === '教材解析') entry.httpStatus = response.status;
  entry.requestId = response.headers.get('x-request-id');
  if (!response.ok)
    throw Error(
      'API HTTP ' + response.status + '，请检查地域、模型、额度及参数',
    );
  if (!response.headers.get('content-type')?.includes('text/event-stream')) {
    const r = await response.json();
    entry.usage = r.usage;
    entry.requestId = r.id || entry.requestId;
    checkOutputLength(r.choices?.[0]);
    return r.choices?.[0]?.message?.content;
  }
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let raw = '',
    buffer = '',
    ended = false;
  while (true) {
    const { value, done } = await reader.read();
    buffer += value || '';
    const rows = buffer.split(/\r?\n/);
    buffer = done ? '' : rows.pop();
    for (const line of rows) {
      if (!line.startsWith('data:')) continue;
      const s = line.slice(5).trim();
      if (s === '[DONE]') {
        // The SSE terminator is definitive. Do not wait for a proxy to close the connection.
        reader.cancel().catch(() => {});
        return raw;
      }
      if (!s) continue;
      const r = JSON.parse(s);
      check(!r.error, '模型处理失败');
      entry.usage = r.usage || entry.usage;
      entry.requestId = r.id || entry.requestId;
      if (r.choices?.[0]?.finish_reason === 'length')
        reader.cancel().catch(() => {});
      checkOutputLength(r.choices?.[0]);
      raw += r.choices?.[0]?.delta?.content || '';
      if (r.choices?.[0]?.finish_reason === 'stop') ended = true;
    }
    if (done) break;
  }
  check(ended, '模型响应中断，请重试');
  return raw;
}
const provider = {
  async chat({
    task,
    model,
    prompt,
    signal,
    media = [],
    seconds,
    validate = (v) => v,
    retries = 0,
    lessonDate,
    whole,
  }) {
    const url = endpoint(true);
    check(model, '请配置任务模型');
    const audioInput = media.find((v) => v.type === 'input_audio');
    const params = JSON.parse(settings.params);
    if (whole) {
      check(!retries && !media.length, '整段录音不支持自动重发');
      params.max_tokens = whole.limit;
    }
    let correction = '';
    for (let n = 0; n <= retries; n++) {
      const text = prompt + correction;
      const body = {
        ...params,
        model,
        messages: [
          {
            role: 'user',
            content: media.length ? [...media, { type: 'text', text }] : text,
          },
        ],
        stream: true,
        stream_options: { include_usage: true },
      };
      if (audioInput || whole) {
        body.modalities = ['text'];
        delete body.response_format;
      } else if (!settings.noJSON)
        body.response_format = { type: 'json_object' };
      const { result, entry } = await metered(
        {
          task,
          model,
          seconds,
          estimatedInput: Math.max(
            task === '每日课件' ? 30000 : 0,
            Math.ceil(text.length / 2) +
              media.length * 1500 +
              Math.ceil((seconds || 0) * 7),
          ),
          estimatedOutput: params.max_tokens || 6000,
        },
        signal,
        async (entry) => {
          const res = await request(
            url,
            JSON.stringify(body),
            signal,
            false,
            false,
            {
              audioSize: audioInput?.input_audio.data.length,
              uploadConfig: whole?.config,
            },
          );
          if (audioInput && res.status === 413)
            throw Error('API HTTP 413，音频请求过大，请尝试短段上传');
          if (!whole) return readChat(res, entry, signal);
          // Never store raw audio response metadata or temporary URLs.
          const info = {};
          try {
            const output = await readChat(res, info, signal);
            check(
              !/oss:\/\/|dashscope-instant\//i.test(output),
              '模型返回了临时文件地址，已拒绝保存',
            );
            return output;
          } finally {
            entry.usage = Object.fromEntries(
              [
                'prompt_tokens',
                'completion_tokens',
                'input_tokens',
                'output_tokens',
              ]
                .filter((k) => Number.isFinite(info.usage?.[k]))
                .map((k) => [k, info.usage[k]]),
            );
          }
        },
        whole &&
          (async () => {
            const input_audio = await whole.prepare();
            body.messages[0].content = [
              { type: 'input_audio', input_audio },
              { type: 'text', text },
            ];
          }),
      );
      try {
        check(filled(result), '模型没有返回正文');
        const parsed = jsonOutput(result);
        const obj = lessonDate ? dailyLessonObject(parsed, lessonDate) : parsed;
        check(
          obj && typeof obj === 'object' && !Array.isArray(obj),
          '模型应返回对象',
        );
        return { value: validate(obj), entry, raw: result };
      } catch (e) {
        if (n === retries) throw Error('模型输出校验失败 · ' + e.message);
        correction =
          '\n上次未通过本地校验，原因 ' +
          e.message +
          '。请重新生成完整 JSON 并严格检查。';
      }
    }
  },
};
async function checkChatConnection(model) {
  const response = await request(
    endpoint(true),
    JSON.stringify({
      model,
      messages: [{ role: 'user', content: 'test' }],
      stream: true,
    }),
    undefined,
    false,
    true,
  );
  response.body?.cancel().catch(() => {});
  return (
    '浏览器可读取 HTTP ' +
    response.status +
    '。检测使用无效测试凭据，401 或 403 可以出现。未验证真实密钥、模型权限或音频上传。'
  );
}
async function probeChat(omni) {
  notify(await checkChatConnection(omni ? settings.omni : settings.daily));
}
