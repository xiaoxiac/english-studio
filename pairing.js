'use strict';
// Only the out-of-band code authenticates the channel. Graph carries ciphertext.
// Both ECDH private keys are ephemeral. No pairing state survives a reload.
const { initPairing, clearPairing } = (() => {
  const ttl = 300000,
    curve = { name: 'ECDH', namedCurve: 'P-256' };
  let active,
    timer,
    legacy,
    connection,
    creating = false;
  const hex = (bytes) =>
    Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  const digest = async (text) =>
    hex(
      new Uint8Array(await crypto.subtle.digest('SHA-256', vaultBytes(text))),
    );
  const keyPair = () => crypto.subtle.generateKey(curve, false, ['deriveBits']);
  const pub = async (keys) =>
    new Uint8Array(await crypto.subtle.exportKey('raw', keys.publicKey));
  const group = (s) =>
    s
      .match(/.{1,4}/g)
      .join(' ')
      .toUpperCase();
  const status = (text) => {
    $(localHeader ? 'pairReport' : 'pairStatus').textContent = text;
  };
  const account = () => cloud.account?.homeAccountId;
  function clearPairing() {
    clearTimeout(timer);
    active?.controller.abort();
    active?.secret?.fill(0);
    active = null;
    $('pairInput').value = $('pairPhoto').value = '';
    $('pairTicket').hidden = $('pairConfirm').hidden = true;
    $('pairCode').textContent =
      $('pairCompare').textContent =
      $('pairFingerprint').textContent =
        '';
    $('pairQR').width = 1;
    $('pairRequest').hidden =
      $('pairLogin').hidden =
      $('pairClient').closest('label').hidden =
        false;
  }
  function current(r) {
    check(
      active === r &&
        r.account === account() &&
        Date.now() < r.until &&
        r.until <= Date.now() + ttl,
      '配对已取消、过期或账号已变更，请重新开始',
    );
    if (r.host) {
      ensureUnlocked();
      check(
        cloud.session === r.session && localHeader.shortcut && localKeys.sync,
        '请重新连接家庭同步',
      );
    } else check(!localHeader, '本机已有学习库');
  }
  function begin(host) {
    check(account() && cloud.identity, '请先登录同一个 Microsoft 个人账号');
    if (host) {
      ensureUnlocked();
      check(
        localKeys.sync && localHeader.shortcut && cloud.session,
        '请先在本机连接 OneDrive 家庭同步',
      );
    }
    clearPairing();
    const controller = new AbortController();
    const r = (active = {
      host,
      controller,
      session: cloud.session,
      store: connectedStore(controller.signal),
      account: account(),
      until: Date.now() + ttl,
    });
    expire(r);
    return r;
  }
  function expire(r) {
    current(r);
    clearTimeout(timer);
    timer = setTimeout(
      () => {
        if (r === active) {
          if (!r.host) removeTemporary(r);
          clearPairing();
          status('配对已超时，请重新生成配对码。');
        }
      },
      Math.max(0, r.until - Date.now()),
    );
  }
  async function bind(r, code) {
    const hash = await digest('studio/pair/v1/' + code);
    r.request = 'pair-request-' + hash + '.bin';
    r.reply = 'pair-reply-' + hash + '.bin';
    r.context = JSON.stringify([
      'studio/pair/v1',
      location.origin,
      r.account,
      r.vault,
      hash,
    ]);
    r.secret = Uint8Array.from(code.match(/../g), (v) => parseInt(v, 16));
    r.requestKey = await openDataKey(r.secret);
  }
  async function fingerprint(r) {
    return group(
      (await digest(r.context + '|' + r.until + '|' + toURL64(r.peer))).slice(
        0,
        12,
      ),
    );
  }
  async function channel(r, keys, peer, serverPublic) {
    const other = await crypto.subtle.importKey('raw', peer, curve, false, []);
    const shared = new Uint8Array(
      await crypto.subtle.deriveBits(
        { name: 'ECDH', public: other },
        keys.privateKey,
        256,
      ),
    );
    try {
      const material = await crypto.subtle.importKey(
        'raw',
        shared,
        'HKDF',
        false,
        ['deriveKey'],
      );
      const aad = [
        r.context,
        'reply',
        r.until,
        toURL64(r.peer),
        toURL64(serverPublic),
      ].join('|');
      const key = await crypto.subtle.deriveKey(
        {
          name: 'HKDF',
          hash: 'SHA-256',
          salt: r.secret,
          info: vaultBytes(aad),
        },
        material,
        { name: 'AES-GCM', length: 256 },
        false,
        ['encrypt', 'decrypt'],
      );
      return { key, aad };
    } finally {
      shared.fill(0);
    }
  }
  async function familyPayload(raw, header) {
    const local = await localMaterial(raw, header.id);
    const data = new Uint8Array(64);
    try {
      for (const [i, name] of ['sync', 'backup'].entries()) {
        const bytes = new Uint8Array(
          await unwrapLocal(
            local.aes,
            header.id + '/family/' + name,
            header.family[name],
          ),
        );
        try {
          check(bytes.length === 32, '家庭密钥异常');
          data.set(bytes, i * 32);
        } finally {
          bytes.fill(0);
        }
      }
      return data;
    } catch (e) {
      data.fill(0);
      throw e;
    }
  }
  async function install(raw, id, shortcut, payload, r) {
    const local = await localMaterial(raw, id);
    const header = { id, passkeyOnly: true, shortcut, family: {} };
    for (const [i, name] of ['sync', 'backup'].entries()) {
      const ctx = id + '/family/' + name;
      const part = payload.subarray(i * 32, i * 32 + 32);
      const wrap = (header.family[name] = await wrapLocal(
        local.aes,
        ctx,
        part,
      ));
      const test = await unwrapLocal(local.aes, ctx, wrap);
      try {
        sameMaster(part, test);
      } finally {
        new Uint8Array(test).fill(0);
      }
    }
    const keys = await familyMaterial(raw, id, header.family);
    let link;
    if (r) {
      current(r);
      const h = await readCloudHeader(r, await r.store.list());
      const bytes = new Uint8Array(
        await unwrapLocal(keys.sync, 'studio/family/sync/' + r.vault, h.wrap),
      );
      try {
        check(bytes.length === 32, '云端密钥异常');
        link = {
          id: 'connection',
          vault: r.vault,
          account: r.account,
          family: true,
          options: { audio: false, pdf: false },
          protectedKey: encodeSmall(bytes),
        };
      } finally {
        bytes.fill(0);
      }
      current(r);
    }
    // Remove temporary ciphertext only after committing, before the normal reload.
    await migrateLocal(
      keys,
      header,
      link,
      () => {
        if (r) current(r);
      },
      r ? () => cleanup(r) : undefined,
    );
  }
  async function removeTemporary(r) {
    // Never delete using a different account. Cancellation cannot depend on the network.
    if (!r?.request || r.account !== account()) return;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 3500);
    try {
      const store = connectedStore(controller.signal);
      await Promise.allSettled(
        [r.request, r.reply].map(async (n) => store.removePair(n)),
      );
    } catch {
    } finally {
      clearTimeout(timeout);
    }
  }
  async function cleanup(r) {
    clearTimeout(timer);
    await Promise.race([
      removeTemporary(r),
      new Promise((resolve) => setTimeout(resolve, 2500)),
    ]);
    clearPairing();
  }
  async function readCloudHeader(r, names) {
    const files = names.filter((n) => /^vault-[a-f0-9-]+\.json$/.test(n));
    check(
      files.length === 1,
      '请核对账号与应用 ID，先在原设备连接唯一的家庭同步库',
    );
    const id = files[0].slice(6, -5);
    check(!r.vault || r.vault === id, '云端家庭库已变更');
    r.vault = id;
    const file = names.includes('family-' + id + '.json')
      ? 'family-' + id + '.json'
      : files[0];
    const body = await r.store.read(file);
    check(body.size < 8192, '云端密钥文件无效');
    const h = JSON.parse(await body.text());
    check(
      h.version === 2 && h.id === id && typeof h.wrap === 'string',
      '请先在原设备升级并连接家庭同步',
    );
    return h;
  }
  async function register(id, raw) {
    check(
      !localHeader && navigator.locks && webAuthnAvailable,
      '此浏览器无法使用纯通行密钥模式',
    );
    status('请按系统提示注册通行密钥，再完成两次验证。');
    try {
      return await testedShortcut(raw, id);
    } catch {
      throw Error(
        '未完成 PRF 加解密验证。请重试或更换支持 PRF 的浏览器和认证器。原资料未改动。',
      );
    }
  }
  async function reunseal(id, shortcut) {
    const key = await localPRF(shortcut, id);
    return new Uint8Array(await unwrapLocal(key, id, shortcut.wrap));
  }
  async function vendor(name) {
    const globalName = name === 'qr' ? 'qrcode' : 'jsQR';
    if (!window[globalName])
      await new Promise((resolve, reject) => {
        const script = document.createElement('script');
        script.onload = resolve;
        script.onerror = () =>
          reject(Error('二维码组件不可用，请手动输入配对码'));
        script.src = 'vendor/' + name + '.js';
        document.head.append(script);
      });
    return window[globalName];
  }
  async function draw(r, code) {
    const qr = (await vendor('qr'))(0, 'M');
    current(r);
    qr.addData('ESP1-' + code.toUpperCase());
    qr.make();
    const size = qr.getModuleCount(),
      canvas = $('pairQR'),
      ctx = canvas.getContext('2d');
    canvas.width = canvas.height = (size + 8) * 8;
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.fillStyle = '#000';
    for (let y = 0; y < size; y++)
      for (let x = 0; x < size; x++)
        if (qr.isDark(y, x)) ctx.fillRect((x + 4) * 8, (y + 4) * 8, 8, 8);
    canvas.hidden = false;
  }
  async function photo(file) {
    check(file && file.size <= 20000000, '请选取小于 20 MB 的二维码图片');
    const url = URL.createObjectURL(file);
    try {
      const scan = await vendor('jsqr');
      const img = new Image();
      img.src = url;
      await img.decode();
      const factor = Math.min(
        1,
        1440 / Math.max(img.naturalWidth, img.naturalHeight),
      );
      const canvas = document.createElement('canvas'),
        ctx = canvas.getContext('2d');
      const w = (canvas.width = Math.round(img.naturalWidth * factor)),
        h = (canvas.height = Math.round(img.naturalHeight * factor));
      ctx.drawImage(img, 0, 0, w, h);
      const result = scan(ctx.getImageData(0, 0, w, h).data, w, h);
      check(
        /^ESP1-[A-F0-9]{32}$/.test(result?.data),
        '未识别到配对二维码，请重拍或手动输入',
      );
      return result.data.slice(5);
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  function action(id, fn, event) {
    on(
      id,
      async () => {
        status('');
        try {
          await fn();
        } catch (e) {
          status(
            e.name === 'NotAllowedError'
              ? '未完成通行密钥验证，请重试。'
              : e.errorCode
                ? 'Microsoft 授权失败，请检查应用 ID 和重定向地址。'
                : e.constructor === Error
                  ? safeMessage(e.message)
                  : '无法验证配对。请核对网络、设备时间、账号与配对码后重试。',
          );
        }
      },
      event,
    );
  }
  function receiver(show) {
    $('pairTitle').textContent = show ? '配对已有设备' : '仅用通行密钥';
    $('pairIntro').hidden = $('localInfo').hidden = show;
    $('pairRequest').disabled = !account();
    $('pairChoices').hidden = show;
    $('pairReceiver').hidden = !show;
    $('pairAccount').textContent = account()
      ? '已登录 · ' + cloud.account.username
      : '尚未登录';
    $('pairClient').value = localStorage.getItem('studio.cloudClient') || '';
  }
  function initPairing(existing, old) {
    legacy = existing;
    connection = old;
    if (!legacy && !connection && sessionStorage.getItem('studio.pairing')) {
      receiver(true);
      startCloud()
        .then(() => {
          if (sessionStorage.getItem('studio.pairing')) receiver(true);
        })
        .catch(() => status('登录未完成，请重新登录 Microsoft 个人账号。'));
    }
  }
  action('pairCreate', async () => {
    check(!connection, '请先处理原有同步连接，避免创建重复家庭库');
    if (
      !confirm(
        (legacy
          ? '检测到已有资料，将原地加密。请先在旧版备份并关闭其他标签页。'
          : '') +
          '确认这是第一台设备？没有恢复码。若所有设备的通行密钥或网站数据失效，家庭资料和备份将无法恢复。',
      )
    )
      return;
    creating = true;
    $('pairJoin').disabled = true;
    const id = uid(),
      raw = randomBytes(32),
      payload = randomBytes(64);
    try {
      const shortcut = await register(id, raw);
      await install(raw, id, shortcut, payload);
    } finally {
      raw.fill(0);
      payload.fill(0);
      creating = false;
      $('pairJoin').disabled = false;
      if (!localHeader) receiver(false);
    }
  });
  action('pairJoin', async () => {
    check(
      !creating && !connection && !legacy,
      '检测到本机已有资料或连接。请先备份并在空白浏览器中配对，再导入旧资料。',
    );
    sessionStorage.setItem('studio.pairing', '1');
    receiver(true);
    if (!account()) await startCloud();
    if (sessionStorage.getItem('studio.pairing')) receiver(true);
  });
  action('pairLogin', async () => {
    await loginCloud($('pairClient').value.trim());
  });
  action('pairCancel', () => {
    const r = active;
    if (r?.request && !r.host) removeTemporary(r);
    clearPairing();
    sessionStorage.removeItem('studio.pairing');
    receiver(false);
  });
  action('pairRequest', async () => {
    check(!legacy && !connection && !localHeader, '请选择空白浏览器进行配对');
    check(
      $('pairClient').value.trim() ===
        localStorage.getItem('studio.cloudClient'),
      '应用 ID 已更改，请先重新登录 Microsoft',
    );
    const r = begin(false),
      raw = randomBytes(32);
    $('pairLogin').hidden = $('pairClient').closest('label').hidden = true;
    try {
      r.id = uid();
      r.shortcut = await register(r.id, raw);
      raw.fill(0);
      current(r);
      status('正在确认 OneDrive 家庭库…');
      await readCloudHeader(r, await r.store.list());
      current(r);
      const code = hex(randomBytes(16));
      await bind(r, code);
      r.keys = await keyPair();
      r.peer = await pub(r.keys);
      r.until = Date.now() + ttl;
      expire(r);
      const request = await encryptBytes(
        r.requestKey,
        r.context,
        new Uint8Array([...vaultBytes(String(r.until)), ...r.peer]),
      );
      current(r);
      await r.store.write(r.request, request);
      const fp = await fingerprint(r);
      current(r);
      $('pairFingerprint').textContent = fp;
      $('pairExpiry').textContent = new Date(r.until).toLocaleTimeString();
      $('pairCode').textContent = group(code);
      $('pairQR').hidden = $('pairRequest').hidden = true;
      $('pairTicket').hidden = false;
      status('等待原设备批准。刷新页面会使本次配对失效。');
      await draw(r, code);
    } catch (e) {
      if (active === r && $('pairTicket').hidden) clearPairing();
      throw e;
    } finally {
      raw.fill(0);
    }
  });
  async function inspect(file) {
    const input = takeSecret('pairInput');
    const r = begin(true);
    const code = (file ? await photo(file) : input)
      .replace(/[\s-]/g, '')
      .toLowerCase();
    check(/^[a-f0-9]{32}$/.test(code), '请填写新设备显示的完整临时配对码');
    r.vault = r.session.id;
    await bind(r, code);
    current(r);
    const names = await r.store.list();
    check(
      names.includes(r.request) && !names.includes(r.reply),
      '请求不存在或已批准，请核对账号、配对码及网络',
    );
    const body = await r.store.read(r.request);
    check(body.size === 106, '配对请求无效');
    const request = new Uint8Array(
      await decryptBytes(r.requestKey, r.context, body),
    );
    const until = new TextDecoder().decode(request.slice(0, 13));
    check(/^\d{13}$/.test(until), '配对时间无效');
    r.until = Number(until);
    r.peer = request.slice(13);
    expire(r);
    const fp = await fingerprint(r);
    current(r);
    $('pairCompare').textContent = fp;
    $('pairConfirm').hidden = false;
    r.verified = true;
  }
  $('pairInput').addEventListener('input', () => {
    if (active?.host) {
      const value = $('pairInput').value;
      clearPairing();
      $('pairInput').value = value;
    }
  });
  action('pairInspect', () => inspect());
  action('pairPhoto', () => inspect($('pairPhoto').files[0]), 'change');
  action('pairReject', clearPairing);
  action('pairAuthorize', async () => {
    const r = active;
    check(r?.host && r.verified, '请先核对新设备');
    current(r);
    const { id, shortcut } = localHeader;
    const raw = await reunseal(id, shortcut);
    let payload;
    try {
      current(r);
      payload = await familyPayload(raw, localHeader);
      raw.fill(0);
      const keys = await keyPair(),
        serverPublic = await pub(keys);
      const { key, aad } = await channel(r, keys, r.peer, serverPublic);
      const reply = new Blob([
        serverPublic,
        await encryptBytes(key, aad, payload),
      ]);
      const names = await r.store.list();
      check(
        names.includes(r.request) && !names.includes(r.reply),
        '请求已失效或已批准',
      );
      current(r);
      check(
        (await protectionHeader())?.shortcut?.wrap === shortcut.wrap,
        '通行密钥已变更，请刷新',
      );
      current(r);
      await r.store.write(r.reply, reply);
      if (r === active) {
        clearPairing();
        status('已批准。请在新设备上点「完成配对」。');
      }
    } finally {
      raw.fill(0);
      payload?.fill(0);
    }
  });
  action('pairFinish', async () => {
    const r = active;
    check(r?.keys && !r.host, '请重新配对');
    current(r);
    if (
      !confirm(
        '确认已核对数字并批准？配对后会自动与 ' +
          cloud.account.username +
          ' 双向同步学习资料及收藏音频。本机 API Key 需单独配置。',
      )
    )
      return;
    const raw = await reunseal(r.id, r.shortcut);
    let data;
    try {
      current(r);
      status('正在验证原设备的批准和云端密钥…');
      check(
        (await r.store.list()).includes(r.reply),
        '尚未收到批准，请等待原设备批准后重试',
      );
      const reply = await r.store.read(r.reply);
      check(reply.size === 157, '配对响应无效');
      const serverPublic = new Uint8Array(
        await reply.slice(0, 65).arrayBuffer(),
      );
      const { key, aad } = await channel(r, r.keys, serverPublic, serverPublic);
      data = new Uint8Array(await decryptBytes(key, aad, reply.slice(65)));
      current(r);
      await install(raw, r.id, r.shortcut, data, r);
    } finally {
      raw.fill(0);
      data?.fill(0);
    }
  });
  window.addEventListener('pagehide', clearPairing);
  return { initPairing, clearPairing };
})();
