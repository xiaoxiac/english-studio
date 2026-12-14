'use strict';
// Temporary settings-only experiment. No file picker, lesson or recording access.
(() => {
  if (!$('omniLab')) return;
  const model = 'qwen3.5-omni-plus';
  const samples = {
    short: {
      label: '21 秒',
      seconds: 21,
      size: 256640,
      hash: '9bca190b4b3d8a68d5e7917b1dbcece6efb46175f699521d263f25d55d9fe2d6',
    },
    long: {
      label: '25 分钟',
      seconds: 1500,
      size: 18270941,
      hash: '7b8fce3a07bf8ab06a49620344ed9f7f82a99d6b15a1f0bd8cf32e477d416093',
    },
  };
  const controls = ['labClip', 'labPath', 'labProbe', 'labUpload', 'labInfer'];
  let job;
  function describe() {
    const bytes = $('labClip').value === 'long' ? '17.42 MiB' : '约 251 KiB';
    $('labNote').textContent =
      '整段 M4A · ' +
      bytes +
      ' · ' +
      model +
      '。' +
      ($('labPath').value === 'drive'
        ? '持临时链接可读取样本，结束时尝试移入回收站。'
        : '百炼临时文件约 48 小时后清理。') +
      '每次测试单独上传，请保持前台。';
  }
  describe();
  for (const id of ['labClip', 'labPath'])
    $(id).addEventListener('change', describe);

  async function sample(key, signal) {
    const res = await fetch('omni-' + key + '.bin', {
      signal,
      credentials: 'omit',
      redirect: 'error',
      cache: 'no-store',
    });
    check(res.ok, '样本下载失败');
    const packed = await res.arrayBuffer();
    check((await digest(packed)) === samples[key].hash, '样本校验失败');
    signal.throwIfAborted();
    const audio = fflate.gunzipSync(new Uint8Array(packed));
    check(audio.length === samples[key].size, '样本校验失败');
    return new Blob([audio], { type: 'audio/mp4' });
  }

  async function verify(kind) {
    if (job) return;
    ensureUnlocked();
    const probe = kind === 'probe',
      paid = kind === 'infer';
    const drive = !probe && $('labPath').value === 'drive';
    const key = $('labClip').value === 'long' ? 'long' : 'short';
    const clip = samples[key];
    const start = performance.now(),
      lines = [];
    const log = (msg) => {
      lines.push(
        ((performance.now() - start) / 1000).toFixed(1) + ' 秒 · ' + msg,
      );
      $('labResult').textContent = lines.join('\n');
      $('labResult').hidden = false;
    };
    const status = (msg) => {
      $('labStatus').textContent = msg;
    };
    $('labResult').hidden = true;
    $('labResult').textContent = '';
    if (drive && !cloud.account)
      return status('请先在下方登录 OneDrive 个人账号。');
    const base = probe
      ? checkWorkspace(
          $('workspaceURL')
            .value.trim()
            .replace(/\/(?:api\/v1\/?)?$/, ''),
        )
      : drive && !paid
        ? null
        : access.ready().workspace;
    if (!drive && !base.endsWith('.cn-beijing.maas.aliyuncs.com'))
      return status('本次百炼临时上传验证仅支持已配置的北京业务空间。');
    if (
      !probe &&
      !confirm(
        '上传 ' +
          clip.label +
          '合成样本到' +
          (drive
            ? ' OneDrive，临时链接持有人可读取，结束时尝试移入回收站。'
            : '百炼临时存储，约 48 小时后清理。') +
          (paid
            ? '将把样本地址发给 ' + model + ' 识别一次，可能计费，是否继续？'
            : '仅上传测试，不调用模型。是否继续？'),
      )
    )
      return status('已取消，未发送样本。');
    job = newTask();
    const { signal } = job;
    const timer = setTimeout(() => job?.abort(), 300000);
    for (const id of controls) $(id).disabled = true;
    $('labCancel').hidden = false;
    let stage = '准备测试',
      attempted = false,
      cleanup = null,
      warning = false;
    const step = (msg) => {
      stage = msg;
      status(msg + '…');
      log(msg);
    };
    const guard = () => {
      signal.throwIfAborted();
      ensureUnlocked();
      if (!probe && base)
        check(access.ready().workspace === base, '业务空间已变更');
    };
    async function send(url, init = {}, allowAuthFailure = false) {
      guard();
      const r = await fetch(url, {
        credentials: 'omit',
        redirect: 'error',
        cache: 'no-store',
        referrerPolicy: 'no-referrer',
        signal,
        ...init,
      });
      log('HTTP ' + r.status);
      check(
        r.ok || (allowAuthFailure && [401, 403].includes(r.status)),
        '请求失败',
      );
      return r;
    }
    try {
      let uri;
      const name = 'studio-probe-' + uid() + '.m4a';
      let blob;
      if (!probe) {
        step('下载并校验 ' + clip.label + ' 合成样本');
        blob = await sample(key, signal);
        guard();
      }
      if (!drive) {
        step(probe ? '检测百炼临时上传接口' : '获取百炼临时上传凭证');
        const policyResponse = await send(
          base + '/api/v1/uploads?action=getPolicy&model=' + model,
          {
            headers: {
              Authorization:
                'Bearer ' +
                (probe ? 'invalid-cors-test-key' : await access.token(signal)),
              'Content-Type': 'application/json',
            },
          },
          probe,
        );
        if (probe) {
          policyResponse.body?.cancel().catch(() => {});
          return status(
            '浏览器可读取 HTTP ' +
              policyResponse.status +
              '。检测使用无效凭据，401 或 403 不代表本机密钥失效。未上传音频或调用模型。',
          );
        }
        step('核对临时存储地址与权限');
        const { data: p } = await policyResponse.json();
        check(
          p &&
            /^https:\/\/[a-z0-9-]+\.oss-cn-beijing\.aliyuncs\.com\/?$/.test(
              p.upload_host,
            ) &&
            /^dashscope-instant\/[A-Za-z0-9_/-]+$/.test(p.upload_dir) &&
            p.x_oss_object_acl === 'private' &&
            String(p.x_oss_forbid_overwrite) === 'true',
          '不支持的临时存储配置',
        );
        const path = p.upload_dir + '/' + name;
        const form = new FormData();
        for (const [field, value] of Object.entries({
          OSSAccessKeyId: p.oss_access_key_id,
          Signature: p.signature,
          policy: p.policy,
          'x-oss-object-acl': 'private',
          'x-oss-forbid-overwrite': 'true',
          key: path,
          success_action_status: '200',
        })) {
          check(filled(value), '凭证不完整');
          form.append(field, value);
        }
        form.append('file', blob, name);
        step('上传整份 M4A 到百炼临时存储');
        await send(p.upload_host, { method: 'POST', body: form });
        uri = 'oss://' + path;
      } else {
        step('上传整份 M4A 到 OneDrive');
        const store = connectedStore(signal);
        warning = true;
        const item = await store.write(name, blob);
        check(item?.name === name && filled(item.id), '文件标识不一致');
        cleanup = () => store.removeProbe(name);
        check(item.size === blob.size, '文件大小不符');
        step('核对临时链接与文件摘要');
        const link = await store.probeLink(name);
        check(
          link.hostname === 'my.microsoftpersonalcontent.com' ||
            /\.(1drv\.com|live\.com|onedrive\.com|sharepoint\.com)$/.test(
              link.hostname,
            ),
          '未认可的下载地址',
        );
        const downloaded = await send(link, { redirect: 'follow' });
        check(
          (await digest(await downloaded.arrayBuffer())) ===
            (await digest(await blob.arrayBuffer())),
          '文件摘要不符',
        );
        uri = link.href;
      }
      guard();
      log('整段上传通过');
      if (!paid) return status('上传验证通过，未调用模型。');
      step('核对预算并请求整段识别');
      const { result, entry } = await metered(
        {
          task: '录音上传验证',
          model,
          seconds: clip.seconds,
          estimatedInput: clip.seconds * 7 + 100,
          estimatedOutput: 128,
        },
        signal,
        async (entry) => {
          guard();
          const body = {
            model,
            stream: true,
            stream_options: { include_usage: true },
            modalities: ['text'],
            enable_thinking: false,
            max_tokens: 128,
            messages: [
              {
                role: 'user',
                content: [
                  {
                    type: 'input_audio',
                    input_audio: { data: uri, format: 'm4a' },
                  },
                  {
                    type: 'text',
                    text: 'Identify the three English code phrases announced as first, middle and final markers. Give only the three two-word phrases in order, separated by commas.',
                  },
                ],
              },
            ],
          };
          attempted = true;
          const response = await request(
            endpoint(true),
            JSON.stringify(body),
            signal,
            false,
            false,
            { resolveOss: !drive },
          );
          log('模型 HTTP ' + response.status);
          const info = {};
          const text = await readChat(response, info, signal);
          // Only numeric usage can enter local history, backups or sync.
          const usage = info.usage;
          if (
            Number.isFinite(usage?.prompt_tokens) &&
            Number.isFinite(usage?.completion_tokens)
          )
            entry.usage = {
              prompt_tokens: usage.prompt_tokens,
              completion_tokens: usage.completion_tokens,
            };
          return text;
        },
      );
      guard();
      log(
        entry.usage
          ? '输入 ' + entry.input + ' / 输出 ' + entry.output + ' Token'
          : '服务未返回完整用量，请核对账单',
      );
      step('核对首、中、尾口令');
      const text = String(result || '')
        .toLowerCase()
        .replace(/[^a-z]+/g, ' ');
      const hits = ['orange rabbit', 'purple window', 'silver dolphin'].map(
        (x) => text.indexOf(x),
      );
      log(
        ['开头', '中间', '结尾']
          .map((x, i) => x + (hits[i] >= 0 ? ' ✓' : ' ×'))
          .join('　'),
      );
      status(
        hits.every((x, i) => x >= 0 && (!i || x > hits[i - 1]))
          ? clip.label + '识别通过，三组口令顺序正确。'
          : '识别结果未通过三组口令核对，请先核对用量。',
      );
    } catch (error) {
      const stopped =
        signal.aborted ||
        error.name === 'AbortError' ||
        error.message === '已取消付费调用';
      const http = /^(?:API HTTP |OneDrive [^（）]*（HTTP )(\d{3})/.exec(
        error.message,
      );
      if (http) log('HTTP ' + http[1]);
      if (!stopped && error instanceof TypeError)
        log('未能读取响应，请检查网络或跨域设置。');
      status(
        (stopped ? '已取消或超时' : '未通过') +
          ' · ' +
          stage +
          '。' +
          (attempted ? '可能已计费，未自动重试。' : '没有发起模型识别。'),
      );
    } finally {
      clearTimeout(timer);
      if (cleanup) {
        try {
          await cleanup();
          warning = false;
          log('合成样本已移入 OneDrive 回收站');
        } catch {}
      }
      if (warning)
        log(
          '清理未确认，请检查 OneDrive 应用目录中 studio-probe- 开头的合成样本。',
        );
      $('labCancel').hidden = true;
      for (const id of controls) $(id).disabled = false;
      job.finish();
      job = null;
    }
  }
  on('labCancel', () => job?.abort());
  on('labProbe', () => verify('probe'));
  on('labUpload', () => verify('upload'));
  on('labInfer', () => verify('infer'));
})();
