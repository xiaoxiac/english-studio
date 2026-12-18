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
  .append(el('small', ' · v8.0.13', 'muted'));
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
const conflictLabels = {
  profile: '学习档案',
  textbooks: '教材和解析页',
  learningEvents: '学习记录',
  lessons: '练习课件',
  usage: '用量记录',
  files: 'PDF 和页面附件',
  mp3: '音频',
};
let pendingCloudIssues = [];
let conflictPage = 0;
let conflictScope = '';
let conflictRule = 'local';

function conflictBook(issue) {
  const entry = issue.choices.find((choice) => choice?.courseId);
  if (entry) return entry.courseId;
  if (issue.table === 'textbooks' && issue.choices.some(Boolean))
    return issue.id;
  if (issue.table === 'files') {
    return state.books.find(
      (book) =>
        !book.courseId &&
        (issue.id.startsWith('pdf:' + book.id + ':') ||
          issue.id.startsWith('image:pdf:' + book.id + ':')),
    )?.id;
  }
}
function conflictChoice(issue, rule) {
  if (rule === 'local') return issue.localChoice;
  if (rule === 'remote')
    return issue.remoteChoices.length === 1 ? issue.remoteChoices[0] : -1;
  // Deletions and older records may have no reliable modification date.
  const dates = issue.choices.map((choice) =>
    Date.parse(choice?.updatedAt || choice?.createdAt),
  );
  if (!dates.every(Number.isFinite)) return -1;
  const max = Math.max(...dates);
  const first = dates.indexOf(max);
  return dates.lastIndexOf(max) === first ? first : -1;
}

function renderConflict(issue, updateActions) {
  const { table, choices, fingerprint, localChoice, remoteChoices } = issue;
  const record = choices.find(Boolean);
  const title = [
    record?.name || record?.title || conflictLabels[table] || table,
    record?.page ? '第 ' + record.page + ' 页' : '',
  ]
    .filter(Boolean)
    .join(' · ');
  const box = el('details');
  const summary = el('summary', title);
  box.append(summary);
  const labels = choices.map((choice, i) => {
    const source =
      i === localChoice ? '本机' : remoteChoices.includes(i) ? '云端' : '版本';
    return source + ' ' + (i + 1) + (choice === null ? ' · 删除' : '');
  });
  function updateSelection() {
    const index = cloud.decisions.get(fingerprint);
    summary.textContent =
      title + (index === undefined ? '' : ' · 已选 ' + labels[index]);
  }
  updateSelection();
  box.addEventListener('toggle', () => {
    if (!box.open || box.children.length > 1) return;
    const select = el('select');
    select.setAttribute('aria-label', '为「' + title + '」选择版本');
    options(select, {
      '': '暂不处理',
      ...Object.fromEntries(labels.map((label, i) => ['v' + i, label])),
    });
    if (cloud.decisions.has(fingerprint))
      select.value = 'v' + cloud.decisions.get(fingerprint);
    select.addEventListener('change', () => {
      if (select.value)
        cloud.decisions.set(fingerprint, Number(select.value.slice(1)));
      else cloud.decisions.delete(fingerprint);
      updateSelection();
      updateActions();
    });
    box.append(select);
    choices.forEach((choice, i) => {
      const text = choice ? stringify(choice) : '已删除';
      box.append(
        el('p', labels[i]),
        el(
          'pre',
          text.length > 10000 ? text.slice(0, 10000) + '\n… 预览已截断' : text,
        ),
      );
    });
  });
  return box;
}

function renderCloudIssues() {
  const root = $('cloudIssues');
  root.replaceChildren();
  root.hidden = !pendingCloudIssues.length;
  if (root.hidden) return;
  const byScope = new Map([['', pendingCloudIssues]]);
  const scopes = { '': '全部冲突' };
  function addScope(key, label, issue) {
    if (!byScope.has(key)) byScope.set(key, []);
    byScope.get(key).push(issue);
    scopes[key] = label;
  }
  const bookNames = new Map(
    state.books
      .filter((book) => !book.courseId)
      .map((book) => [book.id, book.name]),
  );
  for (const issue of pendingCloudIssues) {
    addScope(
      'table:' + issue.table,
      conflictLabels[issue.table] || issue.table,
      issue,
    );
    const book = conflictBook(issue);
    if (book)
      addScope(
        'book:' + book,
        '教材 · ' +
          (bookNames.get(book) || issue.choices.find(Boolean)?.name || book),
        issue,
      );
  }
  if (!byScope.has(conflictScope)) conflictScope = '';
  const issues = byScope.get(conflictScope);
  const pageSize = 10;
  conflictPage = Math.min(
    conflictPage,
    Math.ceil(issues.length / pageSize) - 1,
  );
  const start = conflictPage * pageSize;
  root.append(
    el(
      'p',
      '冲突 ' +
        pendingCloudIssues.length +
        ' 条 · 当前范围 ' +
        issues.length +
        ' 条',
    ),
  );
  const scope = el('select');
  scope.setAttribute('aria-label', '冲突处理范围');
  options(scope, scopes, conflictScope);
  scope.addEventListener('change', () => {
    conflictScope = scope.value;
    conflictPage = 0;
    renderCloudIssues();
  });
  const rule = el('select');
  rule.setAttribute('aria-label', '批量选择规则');
  options(
    rule,
    {
      local: '保留本机版本',
      remote: '采用唯一云端版本',
      latest: '采用最后修改的版本',
    },
    conflictRule,
  );
  rule.addEventListener('change', () => {
    conflictRule = rule.value;
    renderCloudIssues();
  });
  const applicable = issues
    .map((issue) => ({ issue, index: conflictChoice(issue, conflictRule) }))
    .filter(({ index }) => index >= 0);
  const selectBatch = action('批量选择 ' + applicable.length + ' 条', () => {
    for (const { issue, index } of applicable)
      cloud.decisions.set(issue.fingerprint, index);
    renderCloudIssues();
  });
  selectBatch.disabled = !applicable.length;
  const toolbar = el('div', null, 'actions');
  toolbar.append(scope, rule, selectBatch);
  root.append(toolbar);
  if (applicable.length < issues.length)
    root.append(
      el(
        'small',
        '此规则可选择 ' +
          applicable.length +
          ' 条。其余可换规则或展开查看版本。',
        'muted',
      ),
    );
  const apply = action('应用选择并同步', async () => {
    if (!cloud.session || cloud.controller || tasks.size) {
      notify('请先连接 OneDrive，并等待当前任务结束');
      return;
    }
    const decisions = new Map(cloud.decisions);
    const deletions = pendingCloudIssues.filter(
      (issue) => issue.choices[decisions.get(issue.fingerprint)] === null,
    ).length;
    if (
      !confirm(
        '确认同步 ' +
          decisions.size +
          ' 条已选版本？' +
          (deletions ? '其中 ' + deletions + ' 条选择了删除版本。' : ''),
      )
    )
      return;
    root.inert = true;
    try {
      await syncNow(true, decisions);
    } finally {
      root.inert = false;
    }
  });
  const clear = action('清空选择', () => {
    cloud.decisions.clear();
    renderCloudIssues();
  });
  function updateActions() {
    const count = cloud.decisions.size;
    apply.textContent = '应用 ' + count + ' 条选择并同步';
    apply.disabled = clear.disabled = !count;
  }
  const selectionBar = el('div', null, 'actions');
  selectionBar.append(apply, clear);
  updateActions();
  root.append(selectionBar);
  for (const issue of issues.slice(start, start + pageSize))
    root.append(renderConflict(issue, updateActions));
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
  if (!issues.length) conflictPage = 0;
  const current = new Set(issues.map((issue) => issue.fingerprint));
  for (const key of cloud.decisions.keys()) {
    if (!current.has(key)) cloud.decisions.delete(key);
  }
  renderCloudIssues();
}
function queueSync(delay = 4000) {
  if (!cloud.session) return;
  clearTimeout(cloudTimer);
  if (!navigator.onLine) {
    cloudStatus('离线 · 联网后同步');
    return;
  }
  cloudTimer = setTimeout(() => {
    cloudTimer = undefined;
    if (!document.hidden) syncNow(false);
  }, delay);
}
async function syncNow(manual = true, submitted = new Map()) {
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
  cloudTimer = undefined;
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
        submitted,
      );
    const result = await (navigator.locks
      ? navigator.locks.request('studio-cloud', { signal }, sync)
      : sync());
    signal.throwIfAborted();
    const { writes, changes, issues } = result;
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
    if (manual || changes.length || writes.length || issues.length) {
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
    }
    cloudStatus(
      issues.length
        ? '待处理冲突 ' + issues.length + ' 条，可在设置批量选择版本'
        : '已同步 · ' + stamp,
    );
    if (!cloudTimer && !document.hidden) queueSync(90_000);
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
