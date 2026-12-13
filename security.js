'use strict';
const toURL64 = (bytes) =>
  encodeSmall(new Uint8Array(bytes))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replace(/=+$/, '');
const fromURL64 = (value) =>
  decodeSmall(value.replaceAll('-', '+').replaceAll('_', '/'));
function takeSecret(id) {
  const field = $(id),
    value = field.value;
  field.value = '';
  return value;
}
function checkWorkspace(value) {
  check(
    /^https:\/\/ws-[a-z0-9-]+\.[a-z0-9-]+\.maas\.aliyuncs\.com$/.test(value),
    '请填写百炼业务空间的官方 HTTPS 地址',
  );
  return value;
}

// Dedicated local record outside all learning, backup and sync tables.
// Only the endpoint is retained for the UI. Decrypt a key at dispatch time.
function deviceAccess() {
  let workspace = '';
  const permitted =
    isSecureContext &&
    (location.origin === 'https://study.xiaoxiac.top' ||
      ['localhost', '127.0.0.1'].includes(location.hostname)) &&
    window.top === window.self;
  function allowDeviceKey() {
    check(permitted, '请在正式独立站点或本机预览中使用百炼密钥');
  }
  const context = () => localHeader.id + '/bailian/v1';
  function ready() {
    allowDeviceKey();
    ensureUnlocked();
    check(workspace, '请在设置中配置本机百炼密钥');
    return { workspace: checkWorkspace(workspace) };
  }
  function show(value) {
    workspace = value;
    $('workspaceURL').value = value;
    $('deviceStatus').textContent = value
      ? '本机已配置 · ' + value
      : '本机尚未配置。离线训练和缓存播放可用。';
  }
  async function load() {
    $('devicePanel').hidden = false;
    if (!permitted) {
      $('deviceStatus').textContent =
        '当前地址不能配置百炼密钥，请使用 https://study.xiaoxiac.top';
      for (const name of ['deviceKey', 'workspaceURL', 'saveDevice'])
        $(name).disabled = true;
      return;
    }
    const entry = await rawRead('protection', 'get', 'bailian');
    $('saveDevice').textContent = '加密保存或更换';
    show(entry?.workspace || '');
    $('clearDevice').textContent = entry ? '清除本机密钥' : '清除当前密钥';
  }
  on('saveDevice', async () => {
    const secret = takeSecret('deviceKey').trim();
    allowDeviceKey();
    ensureUnlocked();
    const address = checkWorkspace(
      $('workspaceURL')
        .value.trim()
        .replace(/\/(?:api\/v1\/?)?$/, ''),
    );
    check(
      /^sk-[a-zA-Z0-9_-]{12,256}$/.test(secret),
      '请填写有效的百炼长期 API Key',
    );
    const bytes = vaultBytes(secret);
    try {
      const cipher = await encryptBytes(
        localKeys.api,
        context() + address,
        bytes,
      );
      ensureUnlocked();
      await navigator.locks.request('studio-db', async () => {
        ensureUnlocked();
        const h = await protectionHeader();
        check(
          h.id === localHeader.id &&
            h.passkeyOnly === true &&
            h.shortcut?.wrap === localHeader.shortcut?.wrap,
          '本机解锁配置已更新，请刷新',
        );
        const entry = { workspace: address, cipher };
        entry.credential = h.shortcut.credential;
        await atomic(['protection'], (s) =>
          s('protection').put(entry, 'bailian'),
        );
      });
      show(address);
      $('clearDevice').textContent = '清除本机密钥';
      notify('已加密保存。可通过短句试听验证模型权限');
    } finally {
      bytes.fill(0);
    }
  });
  on('clearDevice', async () => {
    takeSecret('deviceKey');
    ensureUnlocked();
    if (!confirm('清除本机百炼密钥？如需撤销请在百炼控制台停用。')) return;
    await navigator.locks.request('studio-db', async () => {
      ensureUnlocked();
      await atomic(['protection'], (s) => s('protection').delete('bailian'));
    });
    await load();
  });
  async function token(signal) {
    const address = ready().workspace;
    const entry = await rawRead('protection', 'get', 'bailian');
    ensureUnlocked();
    check(
      localKeys.api && entry?.credential === localHeader.shortcut.credential,
      '请重新验证本机通行密钥',
    );
    check(entry?.workspace === address, '本机配置已变更，请刷新后再试');
    ensureUnlocked();
    const bytes = new Uint8Array(
      await decryptBytes(localKeys.api, context() + address, entry.cipher),
    );
    try {
      signal?.throwIfAborted();
      ensureUnlocked();
      return new TextDecoder().decode(bytes);
    } finally {
      bytes.fill(0);
    }
  }
  return {
    ready,
    load,
    token,
    forget: () => {
      show('');
    },
  };
}
const access = deviceAccess();
