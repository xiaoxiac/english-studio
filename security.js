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
// Check paste syntax only. Model access is verified by the provider on use.
function parseDeviceKey(input) {
  check(input.length <= 4096, '粘贴内容过长，请只复制一枚 API Key');
  const secret = input.replace(
    /^[\s\u200B-\u200F\u2060]+|[\s\u200B-\u200F\u2060]+$/gu,
    '',
  );
  check(secret, '请先粘贴本机的百炼 API Key');
  check(
    !/[*＊•●…]|\.\.\./.test(secret),
    '这是脱敏或省略的内容，请复制创建时保存的完整 API Key',
  );
  check(!/^st-/.test(secret), '临时密钥会过期，请使用百炼通用 API Key');
  check(
    !/^sk-sp-/.test(secret),
    '套餐专属 Key 不适用，请使用当前业务空间的通用 API Key',
  );
  check(
    !/^(?:Bearer\s|Authorization:|(?:export\s+)?DASHSCOPE_API_KEY\s*=|["'“‘`])/i.test(
      secret,
    ),
    '请只粘贴密钥本身，不要包含 Bearer、变量名或引号',
  );
  check(
    secret.startsWith('sk-'),
    '百炼通用 API Key 应以 sk- 开头，请检查复制的内容',
  );
  check(
    !/[\s\u200B-\u200F\u2060]/u.test(secret),
    '密钥中含空格或不可见字符，请从原始来源重新复制',
  );
  check(secret.length >= 15, '密钥可能不完整，请重新复制完整的 API Key');
  // RFC 6750 section 2.1. Never silently change characters inside the token.
  check(
    /^sk-[\w.~+/-]{12,}=*$/.test(secret),
    '密钥中含不支持的字符，请检查标点或引号',
  );
  return secret;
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
    const input = takeSecret('deviceKey');
    allowDeviceKey();
    ensureUnlocked();
    const address = checkWorkspace(
      $('workspaceURL')
        .value.trim()
        .replace(/\/(?:api\/v1\/?)?$/, ''),
    );
    const secret = parseDeviceKey(input);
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
        const entry = { workspace: address, cipher, revision: uid() };
        entry.credential = h.shortcut.credential;
        await atomic(['protection'], (s) =>
          s('protection').put(entry, 'bailian'),
        );
      });
      show(address);
      $('clearDevice').textContent = '清除本机密钥';
      notify('已在本机加密保存，尚未验证百炼权限。短句试听可能计费。');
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
  async function configuration() {
    const address = ready().workspace;
    const entry = await rawRead('protection', 'get', 'bailian');
    ensureUnlocked();
    check(entry?.workspace === address, '本机配置已变更，请刷新后再试');
    return { address, revision: entry.revision || 'original' };
  }
  async function token(signal, config) {
    const address = ready().workspace;
    const entry = await rawRead('protection', 'get', 'bailian');
    ensureUnlocked();
    check(
      localKeys.api && entry?.credential === localHeader.shortcut.credential,
      '请重新验证本机通行密钥',
    );
    check(entry?.workspace === address, '本机配置已变更，请刷新后再试');
    ensureUnlocked();
    if (config)
      check(
        config.address === address &&
          config.revision === (entry.revision || 'original'),
        '本机密钥已变更，请重新分析',
      );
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
    configuration,
    load,
    token,
    forget: () => {
      show('');
    },
  };
}
const access = deviceAccess();
