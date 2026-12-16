'use strict';
const cloudScopes = ['Files.ReadWrite.AppFolder'];
const graphBase = 'https://graph.microsoft.com/v1.0';
const redirectURL = location.origin + location.pathname;
const cloud = {
  decisions: new Map(),
  session: null,
  identity: null,
  account: null,
  controller: null,
};
let cloudTimer;
$('cloudPanel')
  .querySelector('h2')
  .append(el('small', ' · v8.0.9', 'muted'));
function cloudStatus(text) {
  text = safeMessage(text);
  $('cloudInfo').textContent = text;
  $('syncStatus').textContent =
    text.length > 27 ? text.slice(0, 26) + '…' : text;
}
function cloudMessage(error) {
  if (error.name === 'AbortError') return '同步已停止';
  if (error.name === 'OperationError') return '云端文件解密失败，已暂停同步';
  if (error instanceof TypeError)
    return '同步处理失败，已暂停。请保留本机和云端文件。';
  return error.errorCode
    ? 'Microsoft 授权失败，请重新登录（' + error.errorCode + '）'
    : error.message;
}
async function loadIdentity(clientId) {
  check(
    /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(clientId),
    '请填写 Entra 应用客户端 ID',
  );
  check(
    isSecureContext && location.protocol !== 'file:',
    '请从 HTTPS 站点或本机预览页登录',
  );
  if (!window.msal)
    await new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = 'vendor/msal-browser.min.js';
      script.onload = resolve;
      script.onerror = () => reject(Error('登录组件加载失败'));
      document.head.append(script);
    });
  const identity = new msal.PublicClientApplication({
    auth: {
      clientId,
      authority: 'https://login.microsoftonline.com/consumers',
      redirectUri: redirectURL,
      navigateToLoginRequestUrl: false,
    },
    cache: { cacheLocation: 'localStorage' },
  });
  await identity.initialize();
  return identity;
}
function graphStore(identity, account, signal) {
  let root;
  const itemIds = new Map();
  function httpsURL(value) {
    if (typeof value !== 'string' || !/^https:\/\//i.test(value)) return null;
    try {
      const url = new URL(value);
      return url.username || url.password ? null : url;
    } catch {
      return null;
    }
  }
  // Keep request errors separate from local processing and decryption errors.
  // Never expose a signed URL, token or response body in the status message.
  async function transfer(url, label, graphOptions = null) {
    try {
      const res = await fetch(url, {
        credentials: 'omit',
        cache: 'no-store',
        referrerPolicy: 'no-referrer',
        signal,
        ...graphOptions,
      });
      if (!res.ok) {
        const advice =
          res.status === 401 || res.status === 403
            ? '请核对账号和授权后重试'
            : res.status === 507
              ? '请检查 OneDrive 剩余容量'
              : '请稍后重试';
        throw Error(label + '失败（HTTP ' + res.status + '），' + advice);
      }
      if (res.status === 204) return null;
      return graphOptions ? await res.json() : await res.blob();
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof TypeError)
        throw Error(
          label + '失败，请检查网络或浏览器拦截设置。请保留云端文件。',
        );
      if (error instanceof SyntaxError)
        throw Error(label + '返回的数据格式异常');
      throw error;
    }
  }
  async function graph(path, data, method = data ? 'PUT' : 'GET') {
    signal.throwIfAborted();
    const url = httpsURL(
      typeof path === 'string' && path.startsWith('/')
        ? graphBase + path
        : path,
    );
    check(
      url?.origin === 'https://graph.microsoft.com',
      '无效的 Graph 分页地址',
    );
    const { accessToken } = await identity
      .acquireTokenSilent({ account, scopes: cloudScopes })
      .catch(() => {
        throw Error('OneDrive 登录已过期，请重新登录');
      });
    let label = 'OneDrive 获取下载链接';
    if (method === 'PUT') label = 'OneDrive 上传文件';
    else if (method === 'DELETE') label = 'OneDrive 清理配对文件';
    else if (url.pathname.endsWith('/children'))
      label = 'OneDrive 获取文件列表';
    else if (url.pathname.endsWith('/approot'))
      label = 'OneDrive 打开应用文件夹';
    return transfer(url, label, {
      method,
      redirect: 'error',
      headers: {
        Authorization: 'Bearer ' + accessToken,
        ...(data ? { 'Content-Type': 'application/octet-stream' } : {}),
      },
      body: data,
    });
  }
  async function folder() {
    if (!root)
      root = encodeURIComponent((await graph('/me/drive/special/approot')).id);
    return '/me/drive/items/' + root;
  }
  return {
    async list() {
      let path = (await folder()) + '/children?$select=id,name&$top=200';
      const names = [];
      itemIds.clear();
      while (path) {
        const result = await graph(path);
        for (const { id, name } of result.value) {
          names.push(name);
          if (filled(id)) itemIds.set(name, id);
        }
        path = result['@odata.nextLink'];
      }
      return names;
    },
    async read(name) {
      // Listings and uploads already give us the item ID. Lazy downloads
      // may have only a name. Never cache the temporary URL.
      const byId = (id) => '/me/drive/items/' + encodeURIComponent(id);
      const id = itemIds.get(name);
      const path = id
        ? byId(id)
        : (await folder()) + ':/' + encodeURIComponent(name);
      const field = '@microsoft.graph.downloadUrl';
      const metadata = await graph(path + '?select=id,' + field);
      let link = httpsURL(metadata?.[field]);
      if (!link) {
        // Some responses contain just the ID. Retry once without projection.
        const fallback = !id && filled(metadata?.id) ? byId(metadata.id) : path;
        const full = await graph(fallback);
        link = httpsURL(full?.[field]);
      }
      check(
        link,
        'OneDrive 未返回有效的文件下载链接。请保留云端文件，稍后重试。',
      );
      // This short-lived URL is pre-authorized. Never forward a Graph token.
      return transfer(
        link,
        /^(vault|family)-/.test(name)
          ? 'OneDrive 下载家庭密钥文件'
          : 'OneDrive 下载同步文件',
      );
    },
    async removePair(name) {
      check(
        /^pair-(request|reply)-[a-f0-9]{64}\.bin$/.test(name),
        '无效的配对文件',
      );
      return graph((await folder()) + ':/' + name, undefined, 'DELETE');
    },
    async write(name, data) {
      const item = await graph(
        (await folder()) + ':/' + encodeURIComponent(name) + ':/content',
        data,
      );
      if (filled(item?.id)) itemIds.set(name, item.id);
      else itemIds.delete(name);
      return item;
    },
  };
}
function connectedStore(signal) {
  check(cloud.account && cloud.identity, '请先登录 Microsoft 个人账号');
  return graphStore(cloud.identity, cloud.account, signal);
}
// Keep the settings page lightweight even when a fresh import conflicts
// across hundreds of pages. Materialize version text only on expansion.
let pendingCloudIssues = [],
  conflictPage = 0;
function renderCloudIssues() {
  const root = $('cloudIssues');
  root.replaceChildren();
  root.hidden = !pendingCloudIssues.length;
  if (root.hidden) return;
  const pageSize = 10,
    start = conflictPage * pageSize;
  const issues = pendingCloudIssues;
  root.append(el('p', '冲突 ' + issues.length + ' 条 · 每次显示最多 10 条'));
  const canBatch = issues.filter(
    (issue) =>
      ['textbooks', 'files'].includes(issue.table) &&
      issue.choices.length === 2 &&
      issue.localChoice >= 0 &&
      issue.remoteChoices.length === 1 &&
      issue.localChoice !== issue.remoteChoices[0] &&
      issue.choices.every(Boolean),
  );
  if (canBatch.length) {
    const control = el('select');
    control.setAttribute('aria-label', '批量处理教材范围');
    const byBook = new Map();
    for (const issue of canBatch) {
      const row = issue.choices[issue.localChoice];
      const id =
        row.courseId ||
        (issue.table === 'textbooks'
          ? row.id
          : state.books.find(
              (b) => !b.courseId && issue.id.includes('pdf:' + b.id + ':'),
            )?.id) ||
        '';
      if (!byBook.has(id)) byBook.set(id, []);
      byBook.get(id).push(issue);
    }
    const labels = Object.fromEntries(
      [...byBook.keys()].map((id) => [
        id,
        state.books.find((b) => b.id === id)?.name || '未标注教材的条目',
      ]),
    );
    options(control, labels);
    const bar = el('div', null, 'actions');
    function renderActions() {
      const selection = byBook.get(control.value) || [];
      const choose = (local) =>
        action(
          selection.length + ' 条 · ' + (local ? '保留本机' : '采用云端'),
          async () => {
            if (cloud.controller) return notify('请等待本次同步结束');
            if (
              !confirm(
                '对「' +
                  control.selectedOptions[0].textContent +
                  '」的 ' +
                  selection.length +
                  ' 条冲突统一' +
                  (local ? '保留本机' : '采用云端') +
                  '版本？',
              )
            )
              return;
            for (const issue of selection)
              cloud.decisions.set(
                issue.fingerprint,
                local ? issue.localChoice : issue.remoteChoices[0],
              );
            await syncNow();
          },
        );
      bar.replaceChildren(choose(true), choose(false));
    }
    control.addEventListener('change', renderActions);
    root.append(control, bar);
    renderActions();
  }
  for (const {
    table,
    id,
    choices,
    fingerprint,
    localChoice,
    remoteChoices,
  } of issues.slice(start, start + pageSize)) {
    const box = el('details');
    const record = choices.find(Boolean);
    box.append(
      el(
        'summary',
        '版本冲突 · ' +
          (record?.name || record?.title || table) +
          ' ' +
          (record?.page ? '第 ' + record.page + ' 页' : ''),
      ),
    );
    box.addEventListener('toggle', () => {
      if (!box.open || box.children.length > 1) return;
      choices.forEach((choice, i) => {
        const source =
          i === localChoice
            ? '本机'
            : remoteChoices?.includes(i)
              ? '云端'
              : '版本';
        const label = source + ' ' + (i + 1);
        const text = choice ? stringify(choice) : '已删除';
        box.append(
          el('p', label),
          el(
            'pre',
            text.length > 10000
              ? text.slice(0, 10000) + '\\n… 预览已截断'
              : text,
          ),
          action('采用' + label, async () => {
            if (!confirm('确认采用此版本并同步到其他设备？')) return;
            cloud.decisions.set(fingerprint, i);
            await syncNow();
          }),
        );
      });
    });
    root.append(box);
  }
  const pager = el('div', null, 'actions');
  if (start)
    pager.append(
      action('上一页', () => {
        conflictPage--;
        renderCloudIssues();
      }),
    );
  if (start + pageSize < issues.length)
    pager.append(
      action('下一页', () => {
        conflictPage++;
        renderCloudIssues();
      }),
    );
  root.append(pager);
}
function showIssues(issues) {
  pendingCloudIssues = issues;
  conflictPage = 0;
  renderCloudIssues();
}
function queueSync(delay = 4000) {
  if (!cloud.session) return;
  clearTimeout(cloudTimer);
  if (!navigator.onLine) {
    cloudStatus('离线 · 联网后同步');
    return;
  }
  cloudTimer = setTimeout(() => syncNow(false), delay);
}
async function syncNow(manual = true) {
  if (!cloud.session) {
    if (manual) notify('请先连接并解锁 OneDrive');
    return;
  }
  if (cloud.controller || tasks.size || document.hidden) {
    if (manual) notify('等待当前任务完成后同步');
    queueSync();
    return;
  }
  clearTimeout(cloudTimer);
  const controller = (cloud.controller = new AbortController());
  const signal = controller.signal;
  const activeSession = cloud.session;
  cloudStatus('正在同步…');
  try {
    const sync = () =>
      syncRecords(
        connectedStore(signal),
        activeSession,
        cloud.options,
        signal,
        cloud.decisions,
      );
    const result = await (navigator.locks
      ? navigator.locks.request('studio-cloud', { signal }, sync)
      : sync());
    signal.throwIfAborted();
    const { writes, changes, issues } = result;
    cloud.decisions.clear();
    showIssues(issues);
    if (writes.length) {
      await refresh();
      await renderUsage();
      if (writes.some((w) => w.table === 'lessons')) {
        const latest = state.lessons
          .filter((l) => l.batch)
          .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
        if (latest) displayBatch(latest.batch.id);
      }
      if (writes.some((w) => w.table === 'profile') && !cloud.profileDirty)
        profileUI();
      if (
        writes.some((w) => w.table === 'textbooks' || w.table === 'files') &&
        !cloud.bookDirty
      ) {
        if (!$('bookId').value && $('bookId').options.length > 1)
          $('bookId').selectedIndex = 1;
        await selectBook();
      }
    }
    const stamp = new Date().toLocaleString('zh-CN', { hour12: false });
    const summary =
      stamp +
      ' ↑ ' +
      changes.length +
      ' ↓ ' +
      writes.length +
      ' 冲突 ' +
      issues.length;
    $('cloudLog').textContent = [
      summary,
      ...$('cloudLog').textContent.split('\n'),
    ]
      .slice(0, 30)
      .join('\n');
    localStorage.setItem('studio.cloudLog', $('cloudLog').textContent);
    cloudStatus(
      issues.length
        ? '待处理冲突 ' + issues.length + ' 条，请到设置选择版本'
        : '已同步 · ' + stamp,
    );
  } catch (e) {
    if (!signal.aborted) cloudStatus(cloudMessage(e));
    if (e.message.includes('同步期间')) queueSync();
  } finally {
    cloud.controller = null;
  }
}
async function localAttachment(
  table,
  id,
  signal = cloud.session?.controller.signal,
) {
  const local = await get(table, id);
  if (local?.blob) return local;
  if (!cloud.session || !navigator.onLine) return null;
  return downloadAsset(
    connectedStore(signal),
    cloud.session,
    table,
    id,
    signal,
  );
}
function cloudOptions() {
  return { pdf: $('cloudPDF').checked, audio: $('cloudAudio').checked };
}
on('cloudLogin', () => loginCloud($('cloudClient').value.trim()));
async function loginCloud(id) {
  check(!cloud.controller, '请等待同步完成后再登录');
  check(
    !cloud.session || id === localStorage.getItem('studio.cloudClient'),
    '更换应用前请先停止当前同步',
  );
  const identity = await loadIdentity(id);
  localStorage.setItem('studio.cloudClient', id);
  await identity.loginRedirect({
    scopes: cloudScopes,
    prompt: 'select_account',
  });
}
// Only a family-wrapped cloud key is accepted. No personal credential goes to Graph.
async function connectFamily(store, header, id) {
  ensureUnlocked();
  const wrapping = localKeys.sync,
    context = 'studio/family/sync/' + id;
  let raw;
  try {
    if (header) {
      check(
        header.id === id &&
          header.version === 2 &&
          typeof header.wrap === 'string',
        '云端缺少家庭密钥，请先在原设备备份。',
      );
      raw = new Uint8Array(await unwrapLocal(wrapping, context, header.wrap));
      check(raw.length === 32, '云端密钥异常');
    } else {
      raw = randomBytes(32);
      const next = {
        version: 2,
        id,
        wrap: await wrapLocal(wrapping, context, raw),
      };
      const test = await unwrapLocal(wrapping, context, next.wrap);
      try {
        sameMaster(raw, test);
      } finally {
        new Uint8Array(test).fill(0);
      }
      const path = 'vault-' + id + '.json';
      check(
        !(await store.list()).some((n) => n.startsWith('vault-')),
        '另一台设备已连接，请重新检查并连接',
      );
      ensureUnlocked();
      await store.write(path, new Blob([JSON.stringify(next)]));
      const saved = JSON.parse(await (await store.read(path)).text());
      check(
        saved.id === id && saved.version === 2 && saved.wrap === next.wrap,
        '请核对家庭密钥文件后重试',
      );
    }
    ensureUnlocked();
    return { key: await openDataKey(raw), protectedKey: encodeSmall(raw) };
  } finally {
    raw?.fill(0);
  }
}
async function connectCloud() {
  ensureUnlocked();
  check(!cloud.session, '已连接，请使用立即同步');
  const controller = new AbortController();
  const store = connectedStore(controller.signal);
  const names = await store.list();
  const headers = names.filter((n) => /^vault-[a-f0-9-]+\.json$/.test(n));
  check(headers.length <= 1, '发现多个密钥文件，请核对云端文件夹，已暂停同步');
  const old = await get('syncLocal', 'connection');
  if (old)
    check(
      headers.includes('vault-' + old.vault + '.json') &&
        old.account === cloud.account.homeAccountId,
      '与上次的账号或密钥文件不一致，请先停止旧连接',
    );
  const options = cloudOptions();
  if (
    !confirm(
      '将本机与以下 OneDrive 账号双向同步吗？\n' +
        cloud.account.username +
        '\n\n' +
        (headers.length
          ? '将读取已有家庭密钥文件，验证通过后同步。'
          : '将创建并验证家庭密钥文件，然后同步。') +
        '\n同步范围包括学习数据和收藏音频' +
        (options.pdf ? '、教材 PDF 和图片' : '') +
        (options.audio ? '、未收藏的训练音频' : '') +
        '。\n\n建议先备份。点“取消”可返回设置，暂不连接。',
    )
  )
    return;
  const id = headers.length ? headers[0].slice(6, -5) : uid();
  if (!headers.length)
    check(
      !names.some((n) => /^(change|family|snapshot|asset)-/.test(n)),
      '云端已有数据但缺少密钥文件，请从回收站恢复',
    );
  const path = names.includes('family-' + id + '.json')
    ? 'family-' + id + '.json'
    : headers[0];
  const header = path
    ? JSON.parse(await (await store.read(path)).text())
    : null;
  check(!path || header?.id === id, '云端密钥文件无效');
  const { key, protectedKey } = await connectFamily(store, header, id);
  await put('syncLocal', {
    id: 'connection',
    vault: id,
    family: true,
    account: cloud.account.homeAccountId,
    options,
    protectedKey,
  });
  cloud.options = options;
  cloud.session = { key, id, controller };
  await syncNow();
}
on('cloudUnlock', async () => {
  try {
    await connectCloud();
  } catch (error) {
    const message = cloudMessage(error);
    cloudStatus(message);
    notify(message);
  }
});
on('cloudNow', () => syncNow());
on('cloudStop', async () => {
  if (
    !confirm(
      '停止本机同步并清除本机登录缓存及解密密钥？学习数据和云端文件将保留。',
    )
  )
    return;
  clearTimeout(cloudTimer);
  cloud.controller?.abort();
  cloud.session?.controller.abort();
  cloud.session = null;
  cloud.account = null;
  cloud.decisions.clear();
  await removeRecord('syncLocal', 'connection');
  localStorage.removeItem('studio.cloudClient');
  $('cloudAccount').textContent = '';
  showIssues([]);
  cloudStatus('云同步已停止');
  if (cloud.identity) await cloud.identity.clearCache();
});
for (const id of ['cloudPDF', 'cloudAudio'])
  on(
    id,
    async () => {
      if (!cloud.session) return;
      const connection = await get('syncLocal', 'connection');
      cloud.options = cloudOptions();
      await put('syncLocal', { ...connection, options: cloud.options });
      queueSync();
    },
    'change',
  );
on('offlineAudio', () =>
  run(async (signal) => {
    check(cloud.session && navigator.onLine, '请联网并解锁同步');
    const ids = new Set(
      state.lessons
        .filter((l) => l.date >= shift(today(), -30) && l.audioId)
        .map((l) => l.audioId),
    );
    let count = 0;
    for (const id of ids) {
      signal.throwIfAborted();
      $('progress').textContent = '准备离线音频 ' + count + ' / ' + ids.size;
      if (await localAttachment('mp3', id, signal)) count++;
    }
    notify('本机可播放 ' + count + ' / ' + ids.size + ' 份音频');
  }),
);
async function startCloud() {
  $('redirectURL').textContent = redirectURL;
  $('cloudLog').textContent = localStorage.getItem('studio.cloudLog') || '';
  const client = localStorage.getItem('studio.cloudClient');
  if (!client) return;
  $('cloudClient').value = client;
  const identity = (cloud.identity = await loadIdentity(client));
  const response = await identity.handleRedirectPromise();
  const connection = localKeys ? await get('syncLocal', 'connection') : null;
  const account =
    response?.account ||
    identity
      .getAllAccounts()
      .find((a) => a.homeAccountId === connection?.account) ||
    identity.getActiveAccount();
  if (response) view('options');
  if (!account) {
    cloudStatus('请重新登录 OneDrive');
    return;
  }
  cloud.account = account;
  identity.setActiveAccount(account);
  $('cloudAccount').textContent = account.username;
  cloudStatus('已登录 · 请连接家庭同步');
  if (!connection?.family || connection.account !== account.homeAccountId)
    return;
  cloud.options = connection.options;
  $('cloudPDF').checked = !!cloud.options.pdf;
  $('cloudAudio').checked = !!cloud.options.audio;
  if (localKeys && connection.protectedKey) {
    cloud.session = {
      key: await openDataKey(decodeSmall(connection.protectedKey)),
      id: connection.vault,
      controller: new AbortController(),
    };
    await syncNow(false);
  }
}
window.addEventListener('studiochange', () => {
  if (cloud.session) {
    cloudStatus('本机有更改 · 等待同步');
    queueSync();
  }
});
window.addEventListener('online', () => queueSync(500));
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) queueSync(500);
});
for (const id of ['student', 'words'])
  on(id, () => (cloud.profileDirty = true), 'input');
for (const id of ['bookForm', 'material'])
  on(id, () => (cloud.bookDirty = true), 'input');
