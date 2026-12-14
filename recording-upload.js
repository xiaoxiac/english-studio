'use strict';
// Use the same simple multipart POST as the iPhone trial. XHR upload listeners
// change CORS preflight behavior. Report stages and elapsed time, not fake bytes.
function recordingStage(n, label) {
  $('recordStage').hidden = false;
  $('recordStage').value = n;
  $('recordStatus').textContent = label;
  $('progress').textContent = label;
}
async function recordingMetadata(file, signal) {
  const format = /\.(m4a|mp3|wav)$/i.exec(file.name)?.[1].toLowerCase();
  check(format, '整段上传支持 M4A、MP3、WAV，其他格式请尝试分段备用模式');
  const { Input, ALL_FORMATS, BlobSource } = await import(
    './vendor/mediabunny.min.mjs'
  );
  const input = new Input({
    formats: ALL_FORMATS,
    source: new BlobSource(file),
  });
  try {
    const tracks = await input.getTracks();
    check(
      tracks.length === 1 && tracks[0].type === 'audio',
      '请选择单音轨的纯音频文件',
    );
    const track = tracks[0];
    const seconds =
      (await track.computeDuration()) - (await track.getFirstTimestamp());
    signal.throwIfAborted();
    check(Number.isFinite(seconds) && seconds > 0, '无法获取录音时长');
    return { format, seconds };
  } catch (e) {
    signal.throwIfAborted();
    throw Error('无法确认单音轨录音的时长，请检查文件或尝试分段备用模式');
  } finally {
    input.dispose();
  }
}
const uploadLifetime = (48 * 60 - 10) * 60000;
const uploadPrefix = 'class-upload:';
async function pruneUploads() {
  const keys = await transact('syncLocal', 'readonly', (s) =>
    s('syncLocal').getAllKeys(),
  );
  for (const id of keys.filter((k) => k.startsWith(uploadPrefix))) {
    const row = await get('syncLocal', id);
    if (
      row &&
      !(Date.now() >= row.created && Date.now() < row.created + uploadLifetime)
    )
      await removeRecord('syncLocal', id);
  }
}
async function uploadRecording({ file, format, model, config, signal }) {
  const base = config.address;
  check(
    base.endsWith('.cn-beijing.maas.aliyuncs.com'),
    '整段上传目前支持北京业务空间，其他地域请用分段备用模式',
  );
  const controller = new AbortController();
  const stop = () => controller.abort();
  signal.throwIfAborted();
  signal.addEventListener('abort', stop, { once: true });
  const timeout = setTimeout(stop, 300000);
  let stage = '获取上传凭证',
    tick;
  const send = async (url, init) => {
    ensureUnlocked();
    controller.signal.throwIfAborted();
    const r = await fetch(url, {
      ...init,
      referrerPolicy: 'no-referrer',
      credentials: 'omit',
      redirect: 'error',
      cache: 'no-store',
      signal: controller.signal,
    });
    check(
      r.ok,
      stage + '失败（HTTP ' + r.status + '），请检查百炼权限、模型和网络',
    );
    return r;
  };
  try {
    const response = await send(
      base +
        '/api/v1/uploads?action=getPolicy&model=' +
        encodeURIComponent(model),
      {
        headers: {
          Authorization:
            'Bearer ' + (await access.token(controller.signal, config)),
          'Content-Type': 'application/json',
        },
      },
    );
    const { data: p } = await response.json();
    check(
      p &&
        /^https:\/\/[a-z0-9-]+\.oss-cn-beijing\.aliyuncs\.com\/?$/.test(
          p.upload_host,
        ) &&
        /^dashscope-instant\/[A-Za-z0-9_/-]+$/.test(p.upload_dir) &&
        p.x_oss_object_acl === 'private' &&
        String(p.x_oss_forbid_overwrite) === 'true',
      '百炼临时存储地址或权限异常，已阻止上传',
    );
    const name = uid() + '.' + format;
    const path = p.upload_dir + '/' + name;
    const body = new FormData();
    for (const [field, value] of Object.entries({
      OSSAccessKeyId: p.oss_access_key_id,
      Signature: p.signature,
      policy: p.policy,
      'x-oss-object-acl': 'private',
      'x-oss-forbid-overwrite': 'true',
      key: path,
      success_action_status: '200',
    })) {
      check(filled(value), '临时凭证不完整');
      body.append(field, value);
    }
    body.append('file', file, name);
    stage = '上传录音';
    const start = performance.now();
    const update = () =>
      recordingStage(
        1,
        model +
          ' · 正在上传 ' +
          (file.size / 1048576).toFixed(2) +
          ' MiB · ' +
          Math.floor((performance.now() - start) / 1000) +
          ' 秒',
      );
    update();
    tick = setInterval(update, 1000);
    await send(p.upload_host, { method: 'POST', body });
    return 'oss://' + path;
  } catch (error) {
    signal.throwIfAborted();
    if (
      controller.signal.aborted ||
      error instanceof TypeError ||
      error instanceof SyntaxError ||
      error.name === 'NetworkError'
    )
      throw Error(stage + '未收到有效响应，请检查 VPN、代理或切换网络');
    throw error;
  } finally {
    clearInterval(tick);
    clearTimeout(timeout);
    signal.removeEventListener('abort', stop);
  }
}
async function wholeAnalysis({
  file,
  hash,
  model,
  meta,
  signal,
  opts,
  prompt,
}) {
  const id = 'whole:' + hash + ':' + model;
  const done = await get('analysis', id);
  if (done) return done;
  const { format, seconds } = meta;
  const config = await access.configuration();
  const refId = uploadPrefix + id;
  let ready = false,
    dispatched = false;
  try {
    const { value } = await provider.chat({
      task: '整段录音分析',
      model,
      signal,
      seconds,
      prompt,
      whole: {
        config,
        limit: Number(opts.limit),
        async prepare() {
          const saved = await get('syncLocal', refId);
          let data = saved?.uri;
          const reuse =
            !opts.reupload &&
            saved?.address === config.address &&
            saved.revision === config.revision &&
            saved.format === format &&
            Date.now() >= saved.created &&
            Date.now() < saved.created + uploadLifetime &&
            /^oss:\/\/dashscope-instant\/[A-Za-z0-9_/-]+\.(m4a|mp3|wav)$/.test(
              data,
            );
          if (!reuse) {
            recordingStage(1, model + ' · 获取百炼临时上传凭证…');
            const created = Date.now();
            data = await uploadRecording({
              file,
              format,
              model,
              config,
              signal,
            });
            await put('syncLocal', {
              id: refId,
              ...config,
              format,
              created,
              uri: data,
            });
          }
          ready = true;
          signal.throwIfAborted();
          ensureUnlocked();
          recordingStage(
            2,
            model +
              (reuse ? ' · 已复用上传' : ' · 已整段上传') +
              '，正在转写并分析课堂…',
          );
          dispatched = true;
          return { data, format };
        },
      },
      validate: (r) => {
        const part = normalizeRecordingPart(r, seconds);
        return { ...part, report: r.report };
      },
    });
    const row = {
      id,
      model,
      start: 0,
      end: seconds,
      transcript: value.transcript,
      observation: value.observation,
      inference: value.inference,
    };
    if (value.report) {
      try {
        row.report = validateClassReport(value.report);
      } catch {
        // Keep a valid transcript. Ask before a separate synthesis call.
      }
    }
    await put('analysis', row);
    await removeRecord('syncLocal', refId);
    return row;
  } catch (e) {
    const reason = signal.aborted ? '已取消' : safeMessage(e.message);
    $('recordStatus').textContent =
      model +
      ' · ' +
      reason +
      (dispatched ? '。可能已计费，未自动重试。' : '。本次未发起该模型识别。') +
      (ready ? '同一文件和模型可复用上传，疑似失效时可勾选重新上传。' : '');
    throw e;
  }
}
