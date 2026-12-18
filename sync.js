'use strict';
// Each encrypted commit is immutable. A revision only supersedes the parents
// it actually saw. Concurrent heads survive until a parent resolves them.
const cloudTables = [
  'profile',
  'textbooks',
  'learningEvents',
  'lessons',
  'usage',
];
const vaultEncoder = new TextEncoder();
const vaultBytes = (s) => vaultEncoder.encode(s);
const randomBytes = (n) => crypto.getRandomValues(new Uint8Array(n));
const encodeSmall = (a) => btoa(String.fromCharCode(...a));
const decodeSmall = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
async function encryptBytes(key, context, bytes) {
  const iv = randomBytes(12);
  const data = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: vaultBytes(context) },
    key,
    bytes,
  );
  return new Blob([iv, data], { type: 'application/octet-stream' });
}
async function decryptBytes(key, context, blob) {
  const data = new Uint8Array(await blob.arrayBuffer());
  return crypto.subtle.decrypt(
    {
      name: 'AES-GCM',
      iv: data.subarray(0, 12),
      additionalData: vaultBytes(context),
    },
    key,
    data.subarray(12),
  );
}
async function openDataKey(raw) {
  return crypto.subtle.importKey('raw', raw, 'AES-GCM', false, [
    'encrypt',
    'decrypt',
  ]);
}
const encodeRecord = (v) => JSON.stringify(v, portableField);
const sameRecord = (a, b) => encodeRecord(a) === encodeRecord(b);
const recordKey = (table, id) => JSON.stringify([table, id]);
function integrateCommit(index, commit) {
  check(
    commit.version === 1 && Array.isArray(commit.changes),
    '不支持的同步版本，请先更新应用',
  );
  const retired = new Set(index.retired);
  for (const change of commit.changes) {
    const { key, parents, rev, value } = change;
    const [table, id] = JSON.parse(key);
    check(
      recordKey(table, id) === key &&
        filled(id) &&
        [...cloudTables, ...binaryStores].includes(table) &&
        filled(rev) &&
        Array.isArray(parents) &&
        (value === null
          ? table === 'learningEvents' ||
            table === 'textbooks' ||
            (table === 'files' && /^(pdf|image):/.test(id))
          : value.id === id),
      '云端条目无效',
    );
    if (value && binaryStores.includes(table)) {
      check(
        Array.isArray(value.chunks) &&
          value.chunks.length &&
          value.chunks.every((n) => /^asset-[a-f0-9-]+\.bin$/.test(n)),
        '附件索引无效',
      );
      check(table !== 'files' || /^(pdf|image):/.test(id), '附件类型无效');
    } else if (value) {
      const data = Object.fromEntries(
        stores.map((t) => [t, t === table ? [value] : []]),
      );
      validateBackup({ schemaVersion, data });
    }
    for (const parent of parents) retired.add(parent);
    const heads = (index.heads[key] || []).filter(
      (h) => !retired.has(h.rev) && h.rev !== rev,
    );
    if (!retired.has(rev)) heads.push({ rev, value });
    index.heads[key] = heads;
  }
  index.retired = [...retired];
}
// Review words have stable identity across devices even in older profiles.
const reviewKey = (w) => w.word.trim().toLowerCase();
function reviewItem(w) {
  return {
    word: w.word.trim(),
    status: w.status,
    ...(w.note?.trim() ? { note: w.note.trim() } : {}),
  };
}
function mergeReview(base = [], left = [], right = []) {
  const rows = [base, left, right].map(
    (items) => new Map(items.map((w) => [reviewKey(w), reviewItem(w)])),
  );
  const result = [];
  for (const key of new Set(rows.flatMap((row) => [...row.keys()]))) {
    const [before, a, b] = rows.map((row) => row.get(key));
    const changedA = !sameRecord(a, before);
    const changedB = !sameRecord(b, before);
    if (changedA && changedB && !sameRecord(a, b)) return;
    const entry = changedA ? a : b;
    if (entry) result.push(entry);
  }
  return result;
}
function mergeProfile(base, a, b) {
  if (!base || !a || !b) return;
  const combined = { ...base };
  for (const field of new Set([
    ...Object.keys(base),
    ...Object.keys(a),
    ...Object.keys(b),
  ])) {
    if (field === 'updatedAt') continue;
    if (field === 'review') {
      const review = mergeReview(base.review, a.review, b.review);
      if (!review) return;
      combined.review = review;
      continue;
    }
    const left = !sameRecord(base[field], a[field]),
      right = !sameRecord(base[field], b[field]);
    if (left && right && !sameRecord(a[field], b[field])) return;
    combined[field] = left ? a[field] : b[field];
  }
  combined.updatedAt = now();
  return combined;
}
function planChanges(index, local, decisions = new Map()) {
  const writes = [],
    changes = [],
    issues = [];
  for (const key of new Set([...local.keys(), ...Object.keys(index.heads)])) {
    const [table, id] = JSON.parse(key),
      heads = index.heads[key] || [],
      base = index.base[key];
    const value = local.has(key)
      ? local.get(key)
      : binaryStores.includes(table)
        ? (base ?? null)
        : null;
    const dirty =
      base === undefined ? value !== null : !sameRecord(value, base);
    const choices = [];
    if (dirty) choices.push(value);
    for (const head of heads)
      if (!choices.some((v) => sameRecord(v, head.value)))
        choices.push(head.value);
    if (!choices.length) continue;
    let winner = choices[0];
    if (choices.length > 1) {
      // A local edit wins automatically only when the remote base did not change.
      if (dirty && heads.length === 1 && sameRecord(base, heads[0].value))
        winner = value;
      else {
        winner =
          table === 'profile' && choices.length === 2
            ? mergeProfile(base, ...choices)
            : undefined;
        if (winner === undefined) {
          const fingerprint = encodeRecord([key, choices]);
          const choice = decisions.get(fingerprint);
          if (choice === undefined) {
            const localChoice = choices.findIndex((v) => sameRecord(v, value));
            const remoteChoices = choices
              .map((v, i) =>
                heads.some((head) => sameRecord(v, head.value)) ? i : -1,
              )
              .filter((i) => i >= 0);
            issues.push({
              table,
              id,
              choices,
              fingerprint,
              localChoice,
              remoteChoices,
            });
            continue;
          }
          winner = choices[choice];
        }
      }
    }
    if (heads.length !== 1 || !sameRecord(heads[0].value, winner))
      changes.push({
        key,
        value: winner,
        rev: uid(),
        parents: heads.map((h) => h.rev),
      });
    if (!sameRecord(value, winner)) writes.push({ table, id, value: winner });
    index.base[key] = winner;
  }
  return { writes, changes, issues };
}

// An absent attachment may only be waiting for a download. Only an explicit
// removal can delete a previously synced file from the current snapshot.
const removedFilePrefix = 'removed-textbook-file:';
function removeBookFile(s, id) {
  s('files').delete(id);
  s('syncLocal').put({ id: removedFilePrefix + id });
}
async function localRows(index, options) {
  const rows = new Map(),
    removed = [],
    present = new Set(),
    media = [];
  await transact(
    [...cloudTables, ...binaryStores, 'syncLocal'],
    'readonly',
    (s) => {
      for (const table of [...cloudTables, ...binaryStores]) {
        const request = localKeys
          ? s(table).openCursor('metadata')
          : s(table).openCursor();
        request.onsuccess = () => {
          const c = request.result;
          if (!c) return;
          const key = recordKey(table, c.key),
            r = c.value;
          if (table === 'files') present.add(c.key);
          if (cloudTables.includes(table)) rows.set(key, r);
          else {
            const known = index.base[key];
            const permitted =
              table === 'files'
                ? options.pdf && /^(pdf|image):/.test(c.key)
                : options.audio || r.favorite;
            if (known) rows.set(key, known);
            if (permitted && r.blob) {
              const { blob, lastPlayed, chunks, ...row } = r;
              row.id = c.key;
              const reusable =
                known?.name === row.name && known?.size === blob.size;
              if (reusable)
                rows.set(key, {
                  ...row,
                  size: blob.size,
                  mime: blob.type,
                  chunks: known.chunks,
                });
              else media.push({ key, row, blob });
            }
          }
          c.continue();
        };
      }
      const markers = s('syncLocal').getAllKeys();
      markers.onsuccess = () => {
        for (const marker of markers.result) {
          if (!marker.startsWith(removedFilePrefix)) continue;
          const id = marker.slice(removedFilePrefix.length);
          const key = recordKey('files', id);
          if (!present.has(id) && index.base[key]) rows.set(key, null);
          removed.push({ marker, id });
        }
      };
    },
  );
  return { rows, media, removed };
}
async function uploadAssets(store, session, local, signal, available) {
  const size = 4 * 1024 * 1024;
  for (const { key, row, blob: source } of local.media) {
    const blob = source.load ? await source.load() : source;
    const stageId = 'stage:' + session.id + ':' + key;
    const signature = JSON.stringify([row.name, row.createdAt, blob.size]);
    const stage = await get('syncLocal', stageId);
    const chunks =
      stage?.signature === signature &&
      stage.chunks.every((n) => available.has(n))
        ? stage.chunks
        : [];
    for (
      let offset = chunks.length * size;
      offset < blob.size;
      offset += size
    ) {
      signal.throwIfAborted();
      const name = 'asset-' + uid() + '.bin';
      const piece = await blob.slice(offset, offset + size).arrayBuffer();
      await store.write(
        name,
        await encryptBytes(session.key, session.id + name, piece),
      );
      chunks.push(name);
      await put('syncLocal', { id: stageId, signature, chunks });
    }
    if (chunks.length)
      local.rows.set(key, { ...row, size: blob.size, mime: blob.type, chunks });
  }
}
async function syncRecords(store, session, options, signal, decisions) {
  const indexId = 'index:' + session.id;
  const index = (await get('syncLocal', indexId)) || {
    id: indexId,
    heads: {},
    retired: [],
    seen: [],
    base: {},
  };
  const names = await store.list();
  const available = new Set(names);
  const snapshots = names
    .filter((n) => /^snapshot-\d+-[a-f0-9-]+\.bin$/.test(n))
    .sort((a, b) => Number(b.split('-')[1]) - Number(a.split('-')[1]));
  const latest = snapshots[0];
  if (!index.seen.length && latest) {
    const bytes = await decryptBytes(
      session.key,
      session.id + latest,
      await store.read(latest),
    );
    const { seen, retired, heads } = JSON.parse(
      new TextDecoder().decode(bytes),
    );
    check(
      Array.isArray(seen) && Array.isArray(retired) && Array.isArray(heads),
      '快照格式错误',
    );
    index.seen = seen;
    index.retired = retired;
    integrateCommit(index, { version: 1, changes: heads });
  }
  const known = new Set(index.seen);
  check(
    names.includes('vault-' + session.id + '.json'),
    '未找到原同步空间，请核对登录账号',
  );
  check(
    index.seen.every((n) => available.has(n)),
    '云端历史文件缺失，请检查 OneDrive 回收站，已暂停写入',
  );
  for (const name of names.filter(
    (n) => /^change-[a-f0-9-]+\.bin$/.test(n) && !known.has(n),
  )) {
    signal.throwIfAborted();
    const data = await decryptBytes(
      session.key,
      session.id + name,
      await store.read(name),
    );
    integrateCommit(index, JSON.parse(new TextDecoder().decode(data)));
    index.seen.push(name);
  }
  const generation = (await get('syncLocal', 'generation'))?.value;
  const local = await localRows(index, options);
  await uploadAssets(store, session, local, signal, available);
  const result = planChanges(index, local.rows, decisions);
  // Profile drafts apply only their changed fields on save. Textbook drafts
  // still require a stable stored record until the editor saves them.
  const editing = () =>
    cloud.bookDirty && result.writes.some((w) => w.table === 'textbooks');
  check(!editing(), '有尚未保存的编辑，请保存后再次同步');
  if (result.changes.length) {
    const commit = { version: 1, changes: result.changes };
    integrateCommit(index, commit);
    const name = 'change-' + uid() + '.bin';
    const blob = await encryptBytes(
      session.key,
      session.id + name,
      vaultBytes(encodeRecord(commit)),
    );
    signal.throwIfAborted();
    await store.write(name, blob);
    index.seen.push(name);
  }
  signal.throwIfAborted();
  // New devices can start from the encrypted heads instead of replaying years of small changes.
  const checkpoint = latest ? Number(latest.split('-')[1]) : 0;
  if (index.seen.length >= checkpoint + 64) {
    const heads = Object.entries(index.heads).flatMap(([key, items]) =>
      items.map((h) => ({ ...h, key, parents: [] })),
    );
    const name = 'snapshot-' + index.seen.length + '-' + uid() + '.bin';
    const bytes = vaultBytes(
      encodeRecord({ heads, retired: index.retired, seen: index.seen }),
    );
    await store.write(
      name,
      await encryptBytes(session.key, session.id + name, bytes),
    );
  }
  // Recheck inside the same transaction to prevent an incoming update from
  // overwriting a change saved while a network request was outstanding.
  let stale = false;
  await transact(
    [...cloudTables, ...binaryStores, 'syncLocal', 'meta'],
    'readwrite',
    (s) => {
      const guard = s('syncLocal').get('generation');
      guard.onsuccess = () => {
        if (guard.result?.value !== generation || signal.aborted || editing()) {
          stale = true;
          return;
        }
        for (const { table, id, value } of result.writes) {
          if (value === null) {
            s(table).delete(id);
            if (table === 'files' && id.startsWith('pdf:'))
              s('syncLocal').delete(pdfKey(id));
          } else if (table === 'files') {
            const req = s(table).get(id);
            req.onsuccess = () => {
              const stored = req.result;
              // An uploaded PDF's identifier includes its content hash.
              // Page images can be different renders of the same page.
              const blob = id.startsWith('pdf:') ? stored?.blob : undefined;
              s(table).put({
                id,
                name: value.name,
                courseId: value.courseId,
                ...(value.booklet ? { booklet: true } : {}),
                ...(blob ? { blob } : {}),
              });
            };
          } else if (table === 'mp3') {
            const req = s(table).get(id);
            req.onsuccess = () => {
              const local = req.result;
              if (local?.blob && local.name === value.name) {
                const { chunks, mime, size, ...meta } = value;
                s(table).put(
                  { ...meta, lastPlayed: local.lastPlayed, blob: local.blob },
                  id,
                );
              }
            };
          } else s(table).put(value);
          if (table === 'profile' && value)
            s('meta').put({ id: 'seed', version: 1 });
        }
        for (const { marker, id } of local.removed) {
          if (!result.issues.some((i) => i.table === 'files' && i.id === id))
            s('syncLocal').delete(marker);
        }
        for (const { key } of local.media)
          s('syncLocal').delete('stage:' + session.id + ':' + key);
        s('syncLocal').put(index);
        s('syncLocal').put({ id: 'generation', value: uid() });
      };
    },
    true,
  );
  check(!stale, '同步期间本机有新修改，正在等待重新同步');
  return result;
}
async function downloadAsset(store, session, table, id, signal) {
  const index = await get('syncLocal', 'index:' + session.id);
  const data = index?.base[recordKey(table, id)];
  if (!data) return null;
  const { chunks, mime, size, ...metadata } = data;
  const parts = [];
  for (const name of chunks) {
    signal.throwIfAborted();
    parts.push(
      new Blob([
        await decryptBytes(
          session.key,
          session.id + name,
          await store.read(name),
        ),
      ]),
    );
  }
  const blob = new Blob(parts, { type: mime });
  check(blob.size === size, '附件不完整，请重试');
  signal.throwIfAborted();
  const item = { ...metadata, blob, lastPlayed: now() };
  if (table === 'files') delete item.lastPlayed;
  await transact(
    table,
    'readwrite',
    (s) => {
      const req = s(table).get(id);
      req.onsuccess = () => {
        if (!req.result?.blob)
          table === 'mp3' ? s(table).put(item, id) : s(table).put(item);
      };
    },
    true,
  );
  return item;
}
