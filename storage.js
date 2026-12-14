'use strict';
localStorage.removeItem('studio.key');
localStorage.removeItem('studio.base');
const schemaVersion = 2;
const stores = [
  'profile',
  'textbooks',
  'learningEvents',
  'lessons',
  'mp3',
  'files',
  'analysis',
  'usage',
  'meta',
];
const uid = () => crypto.randomUUID();
const now = () => new Date().toISOString();
const database = new Promise((resolve, reject) => {
  // The local-only sync store is intentionally excluded from v2 backup exports.
  const open = indexedDB.open('studio.audio', 4);
  open.onupgradeneeded = () => {
    for (const store of ['protection', 'sealed'])
      if (!open.result.objectStoreNames.contains(store))
        open.result.createObjectStore(store);
    if (!open.result.objectStoreNames.contains('syncLocal'))
      open.result.createObjectStore('syncLocal', { keyPath: 'id' });
    for (const name of stores)
      if (!open.result.objectStoreNames.contains(name))
        open.result.createObjectStore(
          name,
          name === 'mp3' ? undefined : { keyPath: 'id' },
        );
  };
  open.onblocked = () =>
    alert('请关闭其他旧版训练页面，数据库将在关闭后继续升级。');
  open.onerror = () => reject(open.error);
  open.onsuccess = () => {
    open.result.onversionchange = () => open.result.close();
    resolve(open.result);
  };
});
async function transact(names, mode, work, internal = false) {
  ensureUnlocked();
  return navigator.locks.request('studio-db', () => {
    ensureUnlocked();
    return protectedTransaction(names, mode, work, internal);
  });
}
const get = (name, id) => transact(name, 'readonly', (s) => s(name).get(id));
const allRecords = (name) =>
  transact(name, 'readonly', (s) => s(name).getAll());
const put = (name, value) =>
  transact(name, 'readwrite', (s) => s(name).put(value));
const removeRecord = (name, id) =>
  transact(name, 'readwrite', (s) => s(name).delete(id));
function changeRecord(name, id, change) {
  return transact(name, 'readwrite', (s) => {
    const req = s(name).get(id);
    req.onsuccess = () => {
      const updated = change(req.result);
      if (updated)
        name === 'mp3' ? s(name).put(updated, id) : s(name).put(updated);
    };
  });
}
function cache(payload, item) {
  if (!item) return get('mp3', payload).then((r) => (r?.blob ? r : null));
  return changeRecord('mp3', payload, (old) => ({
    ...old,
    ...item,
    id: payload,
    createdAt: now(),
    lastPlayed: now(),
  }));
}
function cleanAudio(days, force = false) {
  return transact('mp3', 'readwrite', (s) => {
    const cursor = localKeys
      ? s('mp3').openCursor('metadata')
      : s('mp3').openCursor();
    cursor.onsuccess = () => {
      const c = cursor.result;
      if (!c) return;
      const a = c.value;
      if (a.blob && !a.favorite) {
        if (
          force ||
          Date.parse(a.lastPlayed || a.createdAt) < Date.now() - days * 86400000
        )
          c.update({ ...a, blob: null });
        else if (!a.createdAt) c.update({ ...a, createdAt: now() });
      }
      c.continue();
    };
  });
}
function eventRecord(type, content, extra = {}) {
  return {
    id: uid(),
    type,
    content,
    createdAt: now(),
    eventDate: today(),
    source: 'parent',
    verificationStatus: 'parent_confirmed',
    tags: [],
    ...extra,
  };
}
function versioned(previous, next) {
  if (!previous) return next;
  const { history = [], ...snapshot } = previous;
  return { ...next, updatedAt: now(), history: [...history, snapshot] };
}
// Secrets are kept in protection/syncLocal. Also reject stray credential
// fields from historical imports at each portable serialization boundary.
function portableField(name, value) {
  if (
    /^(?:(?:bailian[_-]?)?api[_-]?key|authorization|accessToken|refreshToken|tokenSecret|prf(?:Output)?|shortcut|credential(?:Id)?|dek|kek|protectedKey|deviceKey|localKeys|localHeader)$/i.test(
      name,
    )
  )
    return undefined;
  return value;
}
const binaryStores = ['mp3', 'files'];
async function makeBackup(full) {
  const files = Object.create(null),
    data = {};
  // Single snapshot across stores. Use cursor keys for unmodified Phase 1 cache entries.
  await transact(stores, 'readonly', (s) => {
    for (const name of stores) {
      data[name] = [];
      const request = localKeys
        ? s(name).openCursor(full)
        : s(name).openCursor();
      request.onsuccess = () => {
        const c = request.result;
        if (!c) return;
        const { blob, ...row } = c.value;
        row.id = c.key;
        if (full && blob) {
          row.binary = 'files/' + name + '-' + data[name].length;
          row.mime = blob.type;
          files[row.binary] = blob;
        }
        data[name].push(row);
        c.continue();
      };
    }
  });
  const json = JSON.stringify(
    { schemaVersion, exportedAt: now(), data },
    (k, v) => (/^key$/i.test(k) ? undefined : portableField(k, v)),
  );
  if (!full) return new Blob([json], { type: 'application/json' });
  for (const k of Object.keys(files))
    files[k] = new Uint8Array(await files[k].arrayBuffer());
  files['studio.json'] = fflate.strToU8(json);
  const bytes = await new Promise((resolve, reject) =>
    fflate.zip(files, { level: 0 }, (err, v) =>
      err ? reject(err) : resolve(v),
    ),
  );
  return new Blob([bytes], { type: 'application/zip' });
}
async function readBackup(file) {
  let files = {},
    json;
  if (/\.zip$/i.test(file.name)) {
    let size = 0;
    files = fflate.unzipSync(new Uint8Array(await file.arrayBuffer()), {
      filter: (f) => {
        if (
          !/^(studio\.json|files\/(mp3|files)-\d+)$/.test(f.name) ||
          (size += f.originalSize) > 1024 ** 3
        )
          throw Error('压缩包异常或超过 1 GB');
        return true;
      },
    });
    if (!files['studio.json']) throw Error('缺少备份清单');
    json = fflate.strFromU8(files['studio.json']);
  } else json = await file.text();
  const pack = JSON.parse(json);
  if (pack?.portableVersion != null) await verifyPortable(pack);
  return validateBackup(pack, files);
}
function validateBackup(pack, files = {}) {
  const { data, seedVersion } = pack;
  if (
    pack.schemaVersion !== schemaVersion ||
    !data ||
    (seedVersion !== undefined &&
      (seedVersion !== 1 ||
        Object.keys(data).length !== 3 ||
        data.profile?.length !== 1 ||
        data.profile[0]?.id !== 'student')) ||
    !(
      seedVersion === 1 ? ['profile', 'textbooks', 'learningEvents'] : stores
    ).every((k) => Array.isArray(data[k]))
  )
    throw Error('备份格式或版本不兼容');
  for (const [name, list] of Object.entries(data)) {
    if (!stores.includes(name) || !Array.isArray(list))
      throw Error('未知数据表');
    const ids = new Set();
    for (const r of list) {
      if (
        !r ||
        typeof r.id !== 'string' ||
        !r.id ||
        ids.has(r.id) ||
        'blob' in r
      )
        throw Error('记录无效或 ID 重复');
      ids.add(r.id);
      if (r.history != null && !Array.isArray(r.history))
        throw Error('历史版本无效');
      if (r.date != null && typeof r.date !== 'string')
        throw Error('记录日期无效');
      if (name === 'lessons') {
        const canonical = normalizeLesson(r);
        if (
          !filled(r.text) ||
          typeof r.questions !== 'string' ||
          typeof r.speaking !== 'string' ||
          !filled(r.date) ||
          typeof r.createdAt !== 'string' ||
          (r.rows && !canonical.rows) ||
          (r.targetVocabulary &&
            (!Array.isArray(r.targetVocabulary) ||
              !r.targetVocabulary.every(filled)))
        )
          throw Error('课件格式无效');
      }
      if (
        name === 'profile' &&
        (r.id !== 'student' ||
          (r.review &&
            (!Array.isArray(r.review) ||
              !r.review.every((w) => filled(w?.word) && filled(w.status)))))
      )
        throw Error('学生档案无效');
      if (name === 'textbooks' && typeof r.name !== 'string')
        throw Error('教材无效');
      if (
        name === 'learningEvents' &&
        (!r.type ||
          typeof r.content !== 'string' ||
          (r.models && !Array.isArray(r.models)) ||
          typeof r.eventDate !== 'string')
      )
        throw Error('学习记录无效');
      if (name === 'usage' && typeof r.date !== 'string')
        throw Error('用量记录无效');
      if (r.binary) {
        if (
          !binaryStores.includes(name) ||
          !r.binary.startsWith('files/' + name + '-') ||
          !/^files\/(mp3|files)-\d+$/.test(r.binary) ||
          !files[r.binary]
        )
          throw Error('缺少附件');
        r.blob = new Blob([files[r.binary]], { type: r.mime });
        delete r.binary;
        delete r.mime;
      }
    }
  }
  return pack;
}
async function restoreBackup(
  { data, seedVersion, portableVersion },
  replace = false,
  explicitSeed = false,
) {
  if (seedVersion || portableVersion) replace = false;
  await transact([...stores, 'syncLocal'], 'readwrite', (s) => {
    function apply() {
      if (replace) s('syncLocal').clear();
      for (const [name, list] of Object.entries(data)) {
        const target = s(name);
        if (replace) target.clear();
        for (const r of list) {
          const save = (v) =>
            name === 'mp3' ? target.put(v, v.id) : target.put(v);
          if (replace) {
            save(r);
            continue;
          }
          const req = target.get(r.id);
          req.onsuccess = () => {
            if (!req.result) save(r);
            else if (r.blob && !req.result.blob)
              save({ ...req.result, blob: r.blob });
          };
        }
      }
      if (seedVersion) s('meta').put({ id: 'seed', version: seedVersion });
    }
    if (!seedVersion || explicitSeed) return apply();
    const marker = s('meta').get('seed');
    marker.onsuccess = () => {
      if (!marker.result) apply();
    };
  });
}
async function initialize() {
  if (!(await get('meta', 'phase1'))) {
    let draft;
    try {
      draft = JSON.parse(readEditor('studio.draft'));
    } catch {}
    if (draft?.lesson?.trim() && !(await get('lessons', 'phase1'))) {
      await put('lessons', {
        id: 'phase1',
        title: '第一阶段草稿',
        date: today(),
        source: 'manual_created',
        text: draft.lesson,
        questions: draft.questions || '',
        speaking: draft.speaking || '',
        model: draft.model,
        voice: draft.voice,
        rate: draft.rate,
        createdAt: now(),
      });
    }
    await put('meta', { id: 'phase1' });
  }
  const linked = await get('syncLocal', 'connection');
  const local = localPreview();
  $('localSeed').hidden = !local;
  $('seedInfo').textContent = local
    ? '本地预览使用项目 private/seed.json。重新读取会先预览，仅补充缺失记录。'
    : '首次设置请从私人电脑选择 private/seed.json。已配对设备直接同步，无需重复导入。';
  if (
    local &&
    !linked &&
    !(await get('meta', 'seed')) &&
    !(await get('profile', 'student'))
  ) {
    try {
      const pack = await loadLocalSeed();
      await restoreBackup(pack);
    } catch {
      $('seedInfo').textContent =
        '未能自动读取本机初始档案，请检查 private/seed.json 或手动选择文件。';
    }
  }
  if (await get('meta', 'seed'))
    $('seedInfo').textContent += ' 已导入初始档案。';
}
function localPreview() {
  return ['localhost', '127.0.0.1'].includes(location.hostname);
}
async function loadLocalSeed() {
  check(localPreview(), '请从私人设备手动选择初始档案文件');
  const response = await fetch('./private/seed.json', {
    headers: { 'X-Studio-Seed': '1' },
    cache: 'no-store',
    redirect: 'error',
    credentials: 'omit',
  });
  check(response.ok, '未找到 private/seed.json，请确认本机文件存在');
  const pack = validateBackup(await response.json());
  check(pack.seedVersion === 1, '请选择初始档案');
  return pack;
}

// Encrypted exports use an authenticated envelope around the complete JSON or ZIP.
const magic = new TextEncoder().encode('ESTUDIO2');
async function backupKey(key, salt) {
  check(key instanceof CryptoKey, '请先解锁家庭库');
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt, iterations: 600000, hash: 'SHA-256' },
    key,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}
async function sealBackup(blob, key) {
  const salt = crypto.getRandomValues(new Uint8Array(16)),
    iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv },
    await backupKey(key, salt),
    await blob.arrayBuffer(),
  );
  return new Blob([magic, salt, iv, ciphertext], {
    type: 'application/octet-stream',
  });
}
async function unlockBackup(file, material) {
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (!magic.every((b, i) => bytes[i] === b)) throw Error('无法识别加密备份');
  try {
    const key = await backupKey(material, bytes.slice(8, 24));
    const plain = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: bytes.slice(24, 36) },
      key,
      bytes.subarray(36),
    );
    return new File(
      [plain],
      new Uint8Array(plain)[0] === 80 ? 'studio.zip' : 'studio.json',
    );
  } catch {
    throw Error('家庭密钥不匹配或备份损坏');
  }
}
