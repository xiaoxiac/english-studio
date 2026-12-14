'use strict';
// The public header contains only salts and wrapped secrets. The record IDs
// (including old TTS request bodies) are hidden with a keyed digest.
let localKeys, localHeader;
const editor = new Map();
const isEditor = (id) =>
  id === 'studio.draft' || id.startsWith('studio.marks.');
const readEditor = (id) => editor.get(id);
function writeEditor(id, value) {
  ensureUnlocked();
  editor.set(id, value);
  put('syncLocal', { id: 'editor:' + id, value }).catch(() =>
    notify('草稿保存失败，请检查剩余空间'),
  );
}
async function eraseDraft() {
  localStorage.removeItem('studio.draft');
  if (localKeys) await removeRecord('syncLocal', 'editor:studio.draft');
}
async function rawRead(table, method, ...args) {
  const db = await database;
  return new Promise((resolve, reject) => {
    const tx = db.transaction(table);
    const request = tx.objectStore(table)[method](...args);
    tx.oncomplete = () => resolve(request.result);
    tx.onabort = () => reject(tx.error || Error('无法读取学习库'));
  });
}
const protectionHeader = () => rawRead('protection', 'get', 'header');
async function atomic(tables, apply) {
  const db = await database;
  await new Promise((resolve, reject) => {
    const tx = db.transaction(tables, 'readwrite');
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error || Error('加密写入失败，原记录已保留'));
    try {
      apply((name) => tx.objectStore(name));
    } catch (e) {
      tx.abort();
      reject(e);
    }
  });
}
async function localMaterial(raw, id) {
  const base = await crypto.subtle.importKey('raw', raw, 'HKDF', false, [
    'deriveKey',
  ]);
  const derive = (name, algorithm, uses) =>
    crypto.subtle.deriveKey(
      {
        name: 'HKDF',
        hash: 'SHA-256',
        salt: vaultBytes(id),
        info: vaultBytes('studio-local-v1/' + name),
      },
      base,
      algorithm,
      false,
      uses,
    );
  return {
    aes: await derive('data', { name: 'AES-GCM', length: 256 }, [
      'encrypt',
      'decrypt',
    ]),
    mac: await derive('index', { name: 'HMAC', hash: 'SHA-256', length: 256 }, [
      'sign',
    ]),
  };
}
const rangeFor = (table) => IDBKeyRange.bound([table], [table, []]);
async function hiddenKey(keys, table, id) {
  check(typeof id === 'string', '本机记录缺少有效标识');
  return [
    table,
    toURL64(
      await crypto.subtle.sign(
        'HMAC',
        keys.mac,
        vaultBytes(JSON.stringify([table, id])),
      ),
    ),
  ];
}
async function sealRow(keys, table, id, item) {
  const index = await hiddenKey(keys, table, id),
    context = JSON.stringify(index);
  const { blob, ...row } = item;
  const revision = uid();
  const chunks = [];
  if (blob) {
    for (let start = 0; start < blob.size; start += 4194304)
      chunks.push(
        await encryptBytes(
          keys.aes,
          context + revision + chunks.length,
          await blob.slice(start, start + 4194304).arrayBuffer(),
        ),
      );
  }
  const data = await encryptBytes(
    keys.aes,
    context,
    vaultBytes(
      JSON.stringify({
        id,
        row,
        revision,
        count: chunks.length,
        size: blob?.size,
        mime: blob?.type,
      }),
    ),
  );
  return { index, data, chunks };
}
async function openRow(keys, table, item, includeBlob = true) {
  const context = JSON.stringify(item.index);
  const { id, row, revision, count, mime, size } = JSON.parse(
    new TextDecoder().decode(await decryptBytes(keys.aes, context, item.data)),
  );
  check(
    JSON.stringify(await hiddenKey(keys, table, id)) === context &&
      count === item.chunks.length,
    '本机记录损坏',
  );
  if (includeBlob === 'metadata' && mime !== undefined) {
    row.blob = {
      size,
      type: mime,
      load: async () => (await openRow(keys, table, item)).row.blob,
    };
  } else if (includeBlob && mime !== undefined) {
    const parts = [];
    for (const [i, chunk] of item.chunks.entries())
      parts.push(
        new Blob([await decryptBytes(keys.aes, context + revision + i, chunk)]),
      );
    row.blob = new Blob(parts, { type: mime });
  }
  return { id, row };
}

// Web Locks serialize Studio tabs. Resolve reads and WebCrypto outside IDB
// transactions, then commit all staged changes in one native transaction.
async function protectedTransaction(names, mode, work, internal) {
  const keys = localKeys,
    queue = [],
    writes = [];
  const changed =
    !internal &&
    mode === 'readwrite' &&
    [names].flat().some((k) => !['syncLocal', 'meta', 'analysis'].includes(k));
  function read(fn) {
    const request = {};
    queue.push(async () => {
      request.result = await fn();
      request.onsuccess?.();
    });
    return request;
  }
  function store(table) {
    const entries = () => rawRead('sealed', 'getAll', rangeFor(table));
    return {
      get: (id) =>
        read(async () => {
          const index = await hiddenKey(keys, table, id);
          const item = await rawRead('sealed', 'get', index);
          if (!item) return;
          check(item.index[1] === index[1], '本机索引损坏');
          return (await openRow(keys, table, item)).row;
        }),
      getAll: () =>
        read(async () => {
          const rows = [];
          for (const item of await entries())
            rows.push((await openRow(keys, table, item)).row);
          return rows;
        }),
      getAllKeys: () =>
        read(async () => {
          const ids = [];
          for (const item of await entries())
            ids.push((await openRow(keys, table, item, false)).id);
          return ids;
        }),
      openCursor(includeBlob = true) {
        const request = {};
        queue.push(async () => {
          for (const item of await entries()) {
            const { id, row } = await openRow(keys, table, item, includeBlob);
            let more = false;
            request.result = {
              key: id,
              value: row,
              continue: () => (more = true),
              update: (v) => {
                if (v.blob?.load)
                  queue.push(async () =>
                    store(table).put({ ...v, blob: await v.blob.load() }, id),
                  );
                else store(table).put(v, id);
              },
            };
            request.onsuccess?.();
            if (!more) return;
          }
          request.result = null;
          request.onsuccess?.();
        });
        return request;
      },
      put(value, id = value.id) {
        writes.push(async () => {
          const item = await sealRow(keys, table, id, value);
          return (target) => target.put(item, item.index);
        });
        return { result: id };
      },
      delete(id) {
        writes.push(async () => {
          const index = await hiddenKey(keys, table, id);
          return (target) => target.delete(index);
        });
      },
      clear() {
        writes.push(async () => (target) => target.delete(rangeFor(table)));
      },
    };
  }
  const result = work(store);
  for (const step of queue) await step();
  if (changed) store('syncLocal').put({ id: 'generation', value: uid() });
  if (writes.length) {
    check(mode === 'readwrite', '只读操作禁止修改');
    const batch = [];
    for (const prepare of writes) batch.push(await prepare());
    await atomic(['sealed'], (s) =>
      batch.forEach((apply) => apply(s('sealed'))),
    );
    if (changed) window.dispatchEvent(new Event('studiochange'));
  }
  return result?.result;
}

async function wrapLocal(key, id, raw) {
  return encodeSmall(
    new Uint8Array(await (await encryptBytes(key, id, raw)).arrayBuffer()),
  );
}
async function unwrapLocal(key, id, wrapped) {
  try {
    return await decryptBytes(key, id, new Blob([decodeSmall(wrapped)]));
  } catch {
    throw Error('密钥不匹配或文件损坏');
  }
}
// Only two domain-separated secrets travel with this local DEK, both wrapped.
async function familyMaterial(raw, id, family) {
  const keys = await localMaterial(raw, id);
  for (const name of ['sync', 'backup']) {
    const data = await unwrapLocal(
      keys.aes,
      id + '/family/' + name,
      family[name],
    );
    try {
      keys[name] =
        name === 'sync'
          ? await openDataKey(data)
          : await crypto.subtle.importKey('raw', data, 'PBKDF2', false, [
              'deriveKey',
            ]);
    } finally {
      new Uint8Array(data).fill(0);
    }
  }
  return keys;
}
const webAuthnAvailable = !!(
  window.isSecureContext &&
  window.PublicKeyCredential &&
  navigator.credentials?.create &&
  navigator.credentials?.get
);
function displayCapabilities(prf = '待验证', roundTrip = '待验证') {
  $('prfStatus').textContent = [
    'WebAuthn supported · ' + (webAuthnAvailable ? '是' : '否'),
    'PRF supported · ' + prf,
    'Encryption round-trip passed · ' + roundTrip,
  ].join('\n');
}
function sameMaster(a, b) {
  const first = new Uint8Array(a),
    second = new Uint8Array(b);
  check(
    first.length === 32 &&
      second.length === 32 &&
      first.every((v, i) => v === second[i]),
    '密钥验证失败，已保留原数据',
  );
}
async function registerShortcut(id) {
  check(webAuthnAvailable, '请使用支持通行密钥和 PRF 的浏览器');
  const created = await navigator.credentials.create({
    publicKey: {
      rp: { name: 'English Studio', id: location.hostname },
      user: {
        id: randomBytes(32),
        name: 'studio-' + id.slice(0, 8),
        displayName: 'English Studio 本机解锁',
      },
      challenge: randomBytes(32),
      pubKeyCredParams: [
        { type: 'public-key', alg: -7 },
        { type: 'public-key', alg: -257 },
      ],
      authenticatorSelection: {
        residentKey: 'preferred',
        userVerification: 'required',
      },
      hints: ['client-device', 'security-key', 'hybrid'],
      attestation: 'none',
      extensions: { prf: {} },
    },
  });
  return toURL64(created.rawId);
}
async function localPRF(
  { credential, salt, version },
  id = localHeader.id,
  device,
) {
  const assertion = await navigator.credentials.get({
    publicKey: {
      rpId: location.hostname,
      challenge: randomBytes(32),
      userVerification: 'required',
      allowCredentials: [{ type: 'public-key', id: fromURL64(credential) }],
      extensions: { prf: { eval: { first: decodeSmall(salt) } } },
    },
  });
  const bytes = assertion.getClientExtensionResults().prf?.results?.first;
  check(
    toURL64(assertion.rawId) === credential && bytes?.byteLength === 32,
    '设备未返回有效 PRF，请检查浏览器与通行密钥',
  );
  try {
    check(version === 2, '未知的解锁版本');
    const base = await crypto.subtle.importKey('raw', bytes, 'HKDF', false, [
      'deriveKey',
    ]);
    if (device)
      device.api = await crypto.subtle.deriveKey(
        {
          name: 'HKDF',
          hash: 'SHA-256',
          salt: decodeSmall(salt),
          info: vaultBytes('studio-prf-device-api/' + id + '/' + credential),
        },
        base,
        { name: 'AES-GCM', length: 256 },
        false,
        ['encrypt', 'decrypt'],
      );
    return await crypto.subtle.deriveKey(
      {
        name: 'HKDF',
        hash: 'SHA-256',
        salt: decodeSmall(salt),
        info: vaultBytes('studio-prf-kek-v2/' + id + '/' + credential),
      },
      base,
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt', 'decrypt'],
    );
  } finally {
    new Uint8Array(bytes).fill(0);
  }
}
async function migrateLocal(
  keys,
  header,
  connection,
  validate = () => {},
  afterCommit,
) {
  const tables = [...stores, 'syncLocal'];
  $('localInfo').textContent = '正在加密，请保持页面在前台…';
  document.querySelector('main').inert = true;
  try {
    await navigator.locks.request('studio-db', async () => {
      check(!(await protectionHeader()), '其他页面已加密，请刷新');
      const batch = [];
      for (const table of tables) {
        const ids = await rawRead(table, 'getAllKeys');
        for (const id of ids) {
          const row = await rawRead(table, 'get', id);
          check(
            !(table === 'syncLocal' && id === 'connection' && row.key),
            '请先在旧版停止同步并备份',
          );
          batch.push(await sealRow(keys, table, id, row));
        }
      }
      for (const id of Object.keys(localStorage).filter(isEditor)) {
        const name = 'editor:' + id;
        batch.push(
          await sealRow(keys, 'syncLocal', name, {
            id: name,
            value: localStorage.getItem(id),
          }),
        );
      }
      if (connection) {
        check(
          !(await rawRead('syncLocal', 'get', 'connection')),
          '请先停止旧同步',
        );
        batch.push(await sealRow(keys, 'syncLocal', 'connection', connection));
      }
      await atomic([...tables, 'sealed', 'protection'], (s) => {
        validate();
        for (const item of batch) s('sealed').put(item, item.index);
        for (const table of tables) s(table).clear();
        s('protection').add(header, 'header');
      });
      localHeader = header;
      localKeys = keys;
      clearLegacyEditor();
    });
    sessionStorage.removeItem('studio.pairing');
    if (afterCommit) await afterCommit();
    location.reload();
  } catch (e) {
    document.querySelector('main').inert = false;
    $('localInfo').textContent = '请检查可用空间和连接状态，再重试。';
    throw e;
  }
}
function clearLegacyEditor() {
  for (const id of Object.keys(localStorage).filter(isEditor))
    localStorage.removeItem(id);
  // IndexedDB is authoritative. A full LocalStorage must not invalidate a committed migration.
  try {
    localStorage.setItem('studio.encrypted', '1');
  } catch {}
}
async function changeHeader({ idle, maximum }) {
  await navigator.locks.request('studio-db', async () => {
    ensureUnlocked();
    const current = await protectionHeader();
    check(
      current?.passkeyOnly &&
        current.id === localHeader.id &&
        current.shortcut.wrap === localHeader.shortcut.wrap,
      '本机配置已更新，请刷新',
    );
    const header = { ...current, idle, maximum };
    await atomic(['protection'], (s) => s('protection').put(header, 'header'));
    localHeader = header;
  });
}
async function testedShortcut(raw, id) {
  let prf = '未验证';
  try {
    displayCapabilities('正在验证', '待验证');
    const shortcut = {
      version: 2,
      salt: encodeSmall(randomBytes(32)),
      credential: await registerShortcut(id),
    };
    const wrapping = await localPRF(shortcut, id);
    prf = '是';
    displayCapabilities(prf, '请再次验证');
    shortcut.wrap = await wrapLocal(wrapping, id, raw);
    const opened = await unwrapLocal(
      await localPRF(shortcut, id),
      id,
      shortcut.wrap,
    );
    try {
      sameMaster(raw, opened);
    } finally {
      new Uint8Array(opened).fill(0);
    }
    displayCapabilities(prf, '是');
    return shortcut;
  } catch (e) {
    if (e.message?.includes('有效 PRF')) prf = '否';
    displayCapabilities(prf, '否');
    $('compatibility').open = true;
    throw Error('未完成通行密钥验证，原资料未改动。');
  }
}
let idleTimer, lastUsed, sessionStart;
function minutes(value, defaultValue) {
  return Number.isInteger(value) && value >= 1 && value <= 1440
    ? value
    : defaultValue;
}
function remainingTime() {
  const time = Date.now();
  return (
    Math.min(
      lastUsed + minutes(localHeader.idle, 15) * 60000,
      sessionStart + minutes(localHeader.maximum, 60) * 60000,
    ) - time
  );
}
function ensureUnlocked() {
  check(localKeys && remainingTime() > 0, '本机已锁定，请重新解锁');
}
function discardSession() {
  clearPairing();
  clearTimeout(idleTimer);
  localKeys = null;
  access.forget();
  cloud.session?.controller.abort();
  cloud.controller?.abort();
  cloud.session = null;
  for (const task of tasks) task.abort();
  clearInterval(activityTick);
  $('stayActive').checked = false;
  releaseScreen();
  for (const field of document.querySelectorAll('input[type=password]'))
    field.value = '';
  editor.clear();
  pendingBackup = null;
  clearTimeout(cloudTimer);
  cloud.decisions.clear();
  audio.pause();
  preview.pause();
  releaseQuestionAudio();
  for (const url of [objectUrl, previewUrl]) if (url) URL.revokeObjectURL(url);
  source = objectUrl = previewUrl = null;
  document.body.hidden = true;
}
function lockLocal() {
  if (!localKeys) return;
  discardSession();
  location.reload();
}
function scheduleLock(event) {
  if (!localKeys) return;
  clearTimeout(idleTimer);
  if (remainingTime() <= 0) return lockLocal();
  if (event?.isTrusted && event.type !== 'visibilitychange')
    lastUsed = Date.now();
  idleTimer = setTimeout(scheduleLock, Math.max(0, remainingTime()));
}
function showLimits() {
  $('idleMinutes').value = minutes(localHeader.idle, 15);
  $('maxMinutes').value = minutes(localHeader.maximum, 60);
  $('localInfo').textContent =
    '已加密 · 闲置 ' +
    $('idleMinutes').value +
    ' 分钟或解锁满 ' +
    $('maxMinutes').value +
    ' 分钟后锁定并重载。播放期间也会锁定，请及时保存编辑。';
}
function startIdleLock() {
  sessionStart = lastUsed = Date.now();
  for (const name of ['pointerdown', 'keydown', 'touchstart', 'wheel'])
    window.addEventListener(name, scheduleLock, { passive: true });
  document.addEventListener('visibilitychange', scheduleLock);
  window.addEventListener('pageshow', (e) => {
    if (e.persisted) location.reload();
  });
  showLimits();
  scheduleLock();
}
on('saveLimits', async () => {
  const idle = Number($('idleMinutes').value),
    maximum = Number($('maxMinutes').value);
  check(
    minutes(idle, 0) && minutes(maximum, 0) && idle <= maximum,
    '请填写 1–1440 分钟的整数，闲置时间应小于或等于最长会话',
  );
  await changeHeader({ idle, maximum });
  showLimits();
  scheduleLock();
  notify('锁定时间已保存');
});
const lockChannel = window.BroadcastChannel
  ? new BroadcastChannel('studio-lock')
  : null;
if (lockChannel) lockChannel.onmessage = () => lockLocal();
on('lockNow', () => {
  lockChannel?.postMessage('lock');
  lockLocal();
});
window.addEventListener('pagehide', () => {
  if (localKeys) discardSession();
  $('deviceKey').value = '';
});
async function openLocal() {
  displayCapabilities();
  localHeader = await protectionHeader();
  if (!localHeader) {
    const old = await rawRead('syncLocal', 'get', 'connection');
    const existing =
      Object.keys(localStorage).some(isEditor) ||
      (await Promise.all(stores.map((t) => rawRead(t, 'count')))).some(Boolean);
    view('options');
    $('nav').hidden = $('alerts').hidden = true;
    for (const panel of document.querySelectorAll('#options > section'))
      panel.hidden = !panel.contains($('pairSetup'));
    $('options').querySelector('h1').textContent = '保护本机学习库';
    $('localInfo').textContent = old
      ? '发现旧同步连接，请先在旧版备份并停止同步。'
      : existing
        ? '已有资料，请先备份并关闭其他标签页。'
        : '第一次使用请选择创建或配对。';
    $('pairSetup').hidden = !!old;
    if (location.hostname === '127.0.0.1' && !existing && !old) {
      $('localInfo').textContent =
        '新建通行密钥请使用 http://localhost:' +
        location.port +
        '/。切换地址会使用独立的浏览器学习库。';
    }
    initPairing(existing, old);
    document.body.classList.remove('initializing');
    return false;
  }
  const dialog = $('lockScreen');
  dialog.addEventListener('cancel', (e) => e.preventDefault());
  dialog.showModal();
  const { id, shortcut, family } = localHeader;
  if (
    !navigator.locks ||
    !webAuthnAvailable ||
    shortcut?.version !== 2 ||
    !family
  ) {
    $('localPasskey').hidden = true;
    $('unlockInfo').textContent =
      !family || shortcut?.version !== 2
        ? '检测到旧版加密库，已保留原数据。请勿清除网站数据。请先在原网址用旧版完成备份并升级为通行密钥家庭库。'
        : '请使用支持 WebAuthn、PRF 和 Web Locks 的安全浏览器。';
    return false;
  }
  if (!localHeader.passkeyOnly) {
    $('unlockInfo').textContent =
      '此旧库已绑定通行密钥。成功验证后可移除旧的本机解锁方式，保留原档案、家庭密钥和本机 API Key。请先备份。';
    $('localPasskey').textContent = '验证通行密钥并迁移';
  }
  await new Promise((resolve) => {
    $('localPasskey').onclick = async () => {
      $('localPasskey').disabled = true;
      $('lockError').textContent = '';
      try {
        const device = {};
        const raw = await unwrapLocal(
          await localPRF(shortcut, id, device),
          id,
          shortcut.wrap,
        );
        try {
          const keys = await familyMaterial(raw, id, family);
          if (!localHeader.passkeyOnly) {
            if (
              !confirm(
                '已保存备份？本机将仅能用通行密钥解锁，旧版备份与已有云端密钥不会被撤销。',
              )
            )
              return;
            const verified = await unwrapLocal(
              await localPRF(shortcut, id),
              id,
              shortcut.wrap,
            );
            try {
              sameMaster(raw, verified);
            } finally {
              new Uint8Array(verified).fill(0);
            }
            await navigator.locks.request('studio-db', async () => {
              check(
                JSON.stringify(await protectionHeader()) ===
                  JSON.stringify(localHeader),
                '请刷新',
              );
              const next = {
                id,
                shortcut,
                passkeyOnly: true,
                family: { sync: family.sync, backup: family.backup },
                idle: localHeader.idle,
                maximum: localHeader.maximum,
              };
              await atomic(['protection'], (s) =>
                s('protection').put(next, 'header'),
              );
              localHeader = next;
            });
            lockChannel?.postMessage('lock');
          }
          keys.api = device.api;
          localKeys = keys;
          displayCapabilities('是', '是');
        } finally {
          new Uint8Array(raw).fill(0);
        }
        resolve();
      } catch {
        displayCapabilities('本次不可用', '否');
        $('lockError').textContent =
          '验证失败，原数据未改动。请重试或用其他可信设备配对新浏览器。';
      } finally {
        $('localPasskey').disabled = false;
      }
    };
  });
  $('localPasskey').onclick = null;
  clearLegacyEditor();
  startIdleLock();
  for (const item of await allRecords('syncLocal')) {
    if (item.id.startsWith('editor:')) editor.set(item.id.slice(7), item.value);
  }
  $('lockNow').hidden =
    $('localActive').hidden =
    $('pairApprove').hidden =
      false;
  await access.load();
  dialog.close();
  return true;
}
