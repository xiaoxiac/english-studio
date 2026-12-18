import { setupLocal, virtualPRF, setKey, fakeKey } from './local-helpers.js';
const phoneKey = fakeKey(),
  pcKey = fakeKey();
import { chromium } from 'playwright-core';
import { serve } from './serve.js';
import assert from 'node:assert/strict';
const server = await serve();
const browser = await chromium.launch({
  channel: process.env.CHROME_CHANNEL || 'chrome',
});
const errors = [];
const drive = new Map();
const account = 'fixture-account';
async function device(protectedDB = false) {
  const page = await browser.newPage({ viewport: { width: 375, height: 812 } });
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('dialog', (d) => d.accept());
  await page.exposeFunction('driveNames', () => [...drive.keys()].reverse());
  await page.exposeFunction('driveWrite', (n, b) => drive.set(n, b) && true);
  await page.exposeFunction('driveRead', (n) => drive.get(n));
  await virtualPRF(page);
  await page.goto('http://localhost:' + server.address().port);
  await setupLocal(page);
  await setKey(page, protectedDB ? phoneKey : pcKey);

  if (protectedDB) {
    // Exercise real browser CSP and CORS. Mock only at the network boundary.
    const endpoint = 'https://my.microsoftpersonalcontent.com/personal/fixture';
    const observed = [];
    await page.route(endpoint, async (route) => {
      const headers = await route.request().allHeaders();
      observed.push([headers.authorization, headers.cookie, headers.referer]);
      if (observed.length === 2) return route.abort('failed');
      await route.fulfill({
        headers: { 'access-control-allow-origin': '*' },
        body: 'fixture',
      });
    });
    const transport = await page.evaluate(async (endpoint) => {
      const original = window.fetch;
      const graph = 'https://graph.microsoft.com/';
      window.fetch = async (url, init) => {
        if (String(url).startsWith(graph))
          return Response.json({
            id: 'test-file',
            '@microsoft.graph.downloadUrl': endpoint,
          });
        if (String(url) === endpoint) return original(url, init);
        throw Error('Unexpected test request');
      };
      try {
        const store = graphStore(
          {
            acquireTokenSilent: async () => ({ accessToken: 'fixture-token' }),
          },
          {},
          new AbortController().signal,
        );
        const text = await (await store.read('vault-test.json')).text();
        const failure = await store
          .read('vault-test.json')
          .then(() => '', cloudMessage);
        return { text, failure };
      } finally {
        window.fetch = original;
      }
    }, endpoint);
    await page.unroute(endpoint);
    assert.equal(transport.text, 'fixture');
    assert.match(transport.failure, /^OneDrive 下载家庭密钥文件失败/);
    assert.doesNotMatch(transport.failure, /https:|fixture|vault-test/);
    assert.equal(observed.length, 2);
    for (const headers of observed)
      assert.deepEqual(headers, [undefined, undefined, undefined]);
    console.log(
      'PASS OneDrive Personal download through browser CSP without credentials',
    );

    // Keep the transport test fully local, including the pre-authorized download.
    const result = await page.evaluate(async () => {
      const original = window.fetch;
      const requests = [];
      const base = 'https://graph.microsoft.com/v1.0/me/drive';
      const download = 'https://media.example.test/temp';
      const field = '@microsoft.graph.downloadUrl';
      let next = base + '/next';
      let fallbackURL = download;
      window.fetch = async (url, init) => {
        const href = String(url);
        requests.push([href, init.method, init.headers?.Authorization]);
        if (href === download) return new Response('fixture');
        if (href === base + '/special/approot')
          return Response.json({ id: 'root-id' });
        if (href.includes('/children?'))
          return Response.json({
            value: [{ name: 'one', id: 'file-one' }],
            '@odata.nextLink': next,
          });
        if (href === base + '/next')
          return Response.json({ value: [{ name: 'two' }] });
        const select = '?select=id,' + field;
        if (href === base + '/items/file-one' + select)
          return Response.json({ [field]: download });
        if (
          href === base + '/items/test-file' + select ||
          href === base + '/items/root-id:/lazy.bin' + select
        )
          return Response.json({ id: 'test-file' });
        if (href === base + '/items/test-file')
          return Response.json({ [field]: fallbackURL });
        if (init.method === 'PUT') return Response.json({ id: 'test-file' });
        throw Error('Unexpected Graph request');
      };
      try {
        const store = graphStore(
          {
            acquireTokenSilent: async () => ({ accessToken: 'fixture-token' }),
          },
          {},
          new AbortController().signal,
        );
        const names = await store.list();
        await store.write('test.bin', new Blob(['fixture']));
        const bodies = [];
        for (const name of ['test.bin', 'one', 'lazy.bin'])
          bodies.push(await (await store.read(name)).text());
        const failures = [];
        for (fallbackURL of [
          undefined,
          'https://',
          'http://unsafe.test',
          'https://user@unsafe.test/',
        ]) {
          failures.push(
            await store.read('test.bin').then(
              () => '',
              (e) => e.message,
            ),
          );
        }
        next = 'https://unsafe.test/next';
        const paging = await store.list().then(
          () => '',
          (e) => e.message,
        );
        return { names, bodies, failures, paging, requests, download };
      } finally {
        window.fetch = original;
      }
    });
    assert.deepEqual(result.names, ['one', 'two']);
    assert.deepEqual(result.bodies, ['fixture', 'fixture', 'fixture']);
    for (const message of result.failures)
      assert.match(message, /^OneDrive 未返回有效的文件下载链接/);
    assert.match(result.paging, /无效的 Graph 分页地址/);
    assert.match(
      result.requests.find((r) => r[1] === 'PUT')[0],
      /root-id:\/test\.bin:\/content$/,
    );
    for (const [href, , auth] of result.requests) {
      if (href === result.download) assert.ok(!auth);
      else {
        assert.equal(new URL(href).origin, 'https://graph.microsoft.com');
        assert.equal(auth, 'Bearer fixture-token');
      }
    }
    console.log(
      'PASS Graph ID and path downloads, missing/invalid link recovery, pagination and token isolation',
    );
  }
  await page.evaluate(async (id) => {
    window.testDrive = {
      list: driveNames,
      read: async (n) => new Blob([Uint8Array.from(await driveRead(n))]),
      write: async (n, b) =>
        driveWrite(n, [...new Uint8Array(await b.arrayBuffer())]),
    };
    cloud.account = { homeAccountId: id, username: 'example' };
    cloud.identity = { clearCache: async () => {} };
    graphStore = () => testDrive;
    window.syncFixture = async () => {
      await syncNow();
      if (!$('cloudInfo').textContent.match(/^(已同步|待处理)/))
        throw Error($('cloudInfo').textContent);
      return $('cloudIssues').querySelectorAll(':scope > details').length;
    };
  }, account);
  return page;
}
// This suite isolates sync behavior. pairing.js tests key transfer end to end.
const shared = Array.from(crypto.getRandomValues(new Uint8Array(32)));
async function unlock(page, sameFamily = true) {
  if (sameFamily)
    await page.evaluate(async (bits) => {
      localKeys.sync = await openDataKey(Uint8Array.from(bits));
    }, shared);
  await page.locator('nav [data-view="options"]').click();
  await page.click('#cloudUnlock');
  await page.waitForFunction(() => !$('cloudUnlock').disabled);
  return page.locator('#cloudInfo').textContent();
}
try {
  const phone = await device(true),
    pc = await device();
  await phone.evaluate(async () => {
    await put('profile', {
      id: 'student',
      grade: 'fictional',
      focus: 'Initial',
    });
    await put(
      'learningEvents',
      eventRecord('parent_feedback', 'original', { id: 'delete' }),
    );
    await put('files', {
      id: 'recording:abc',
      blob: new Blob(['forbidden recording']),
    });
    await put('files', {
      id: 'pdf:example:xyz',
      courseId: 'example',
      name: 'private.pdf',
      blob: new Blob(['fake pdf']),
    });
    await put('textbooks', { id: 'example', name: 'Book' });
    await put('textbooks', { id: 'target', name: 'Target' });
    await put('textbooks', {
      id: 'pdf:example:xyz:1',
      pdfId: 'pdf:example:xyz',
      courseId: 'example',
      imageId: 'image:pdf:example:xyz:1',
      pdfPage: 1,
      name: 'Lesson',
      verificationStatus: 'parent_confirmed',
    });
    await put('files', {
      id: 'image:pdf:example:xyz:1',
      blob: new Blob(['image']),
    });
    await cache('audio-a', {
      name: 'voice.mp3',
      blob: new Blob(['fake voice']),
      favorite: true,
    });
    await cache('audio-b', { name: 'ignore.mp3', blob: new Blob(['ignore']) });
    $('cloudPDF').checked = true;
    await refresh();
  });
  // Simulate a failed verification after a successful first vault upload.
  await phone.evaluate(() => {
    const read = testDrive.read;
    testDrive.read = async () => {
      testDrive.read = read;
      throw Error('OneDrive 未返回有效的文件下载链接');
    };
  });
  assert.match(await unlock(phone), /未返回有效的文件下载链接/);
  assert.equal(
    await phone.evaluate(
      async () => !!cloud.session || !!(await get('syncLocal', 'connection')),
    ),
    false,
  );
  assert.equal(drive.size, 1);
  const [vault, originalHeader] = [...drive][0];
  assert.match(vault, /^vault-/);
  assert.match(await unlock(phone), /已同步/);
  assert.deepEqual(
    [...drive.keys()].filter((name) => name.startsWith('vault-')),
    [vault],
  );
  assert.deepEqual(drive.get(vault), originalHeader);
  console.log('PASS connection retry reuses uploaded family vault');
  assert.equal(
    await phone.evaluate(async () => {
      const c = await get('syncLocal', 'connection');
      return (
        !!c.protectedKey &&
        !c.key &&
        !(await rawRead('syncLocal', 'count')) &&
        !JSON.stringify(await rawRead('sealed', 'getAll')).includes(
          c.protectedKey,
        )
      );
    }),
    true,
  );
  assert.equal(
    [...drive.keys()].filter((k) => k.startsWith('asset-')).length,
    3,
  );
  for (const [name, b] of drive) {
    assert.doesNotMatch(
      name + Buffer.from(b).toString(),
      /test-secret|fake voice|forbidden recording|private\.pdf|fictional|this is only a fixture/,
    );
  }
  const files = drive.size;
  for (const [page, key] of [
    [pc, pcKey],
    [phone, phoneKey],
  ]) {
    assert.ok(
      await page.evaluate(
        async (expected) => (await access.token()) === expected,
        key,
      ),
    );
  }
  await unlock(pc, false);
  assert.match(await pc.locator('#toast').textContent(), /不匹配/);
  assert.equal(drive.size, files);
  assert.match(await unlock(pc), /已同步/);
  assert.deepEqual(
    await pc.evaluate(async () => [
      (await get('profile', 'student')).grade,
      !!(await get('files', 'pdf:example:xyz')).blob,
      !!(await cache('audio-a')),
      !!(await get('files', 'recording:abc')),
      await syncFixture(),
    ]),
    ['fictional', false, false, false, 0],
  );
  assert.deepEqual(
    await pc.evaluate(async () => [
      await (await localAttachment('mp3', 'audio-a')).blob.text(),
      await (await localAttachment('files', 'pdf:example:xyz')).blob.text(),
      await syncFixture(),
    ]),
    ['fake voice', 'fake pdf', 0],
  );
  assert.equal(drive.size, files);
  assert.ok(
    await pc.evaluate(
      async (expected) => (await access.token()) === expected,
      pcKey,
    ),
  );
  console.log(
    'PASS encrypted sync, wrong family rejection, lazy attachments, no redundant commit',
  );
  await phone.evaluate(async () => {
    await removeRecord('learningEvents', 'delete');
    await put('profile', { ...state.profile, focus: 'from phone' });
    await syncFixture();
  });
  await pc.evaluate(async () => {
    await put('profile', { ...state.profile, grade: 'from computer' });
    await put(
      'learningEvents',
      eventRecord('training_feedback', 'new feedback'),
    );
  });
  assert.equal(await pc.evaluate(() => syncFixture()), 0);
  assert.deepEqual(
    await phone.evaluate(async () => [
      await syncFixture(),
      state.profile.focus,
      state.profile.grade,
      state.events.map((e) => e.content),
    ]),
    [0, 'from phone', 'from computer', ['new feedback']],
  );
  assert.equal(
    await pc.evaluate(async () => !!(await get('learningEvents', 'delete'))),
    false,
  );
  await phone.evaluate(async () => {
    await put('profile', { ...state.profile, focus: 'LEFT' });
    await put('learningEvents', { ...state.events[0], content: 'LEFT' });
    await syncFixture();
  });
  assert.equal(
    await pc.evaluate(async () => {
      await put('profile', { ...state.profile, focus: 'RIGHT' });
      await put('learningEvents', { ...state.events[0], content: 'RIGHT' });
      return syncFixture();
    }),
    2,
  );
  await pc.getByRole('button', { name: '批量选择 2 条', exact: true }).click();
  assert.equal(await pc.evaluate(() => cloud.decisions.size), 2);
  // Automatic sync should keep choices staged until explicitly submitted.
  assert.equal(await pc.evaluate(() => syncFixture()), 2);
  assert.equal(await pc.evaluate(() => cloud.decisions.size), 2);
  await pc
    .getByRole('button', { name: '应用 2 条选择并同步', exact: true })
    .click();
  await pc.waitForFunction(
    () => !cloud.controller && !$('cloudIssues').children.length,
  );
  assert.deepEqual(
    await phone.evaluate(async () => {
      await syncFixture();
      return [state.profile.focus, state.events[0].content];
    }),
    ['RIGHT', 'RIGHT'],
  );
  console.log('PASS two-way edits, deletion markers and conflict resolution');
  for (const [device, word] of [
    [pc, 'computer word'],
    [phone, 'phone word'],
  ]) {
    await device.locator('nav [data-view="memory"]').click();
    await device.click('#addWord');
    await device
      .getByRole('textbox', { name: '复习词汇或知识点' })
      .last()
      .fill(word);
  }
  await phone.click('#saveProfile');
  await phone.waitForFunction(
    () => state.profile.review?.[0]?.word === 'phone word',
  );
  assert.equal(await phone.evaluate(() => syncFixture()), 0);
  // Pull the phone edit while an unsaved computer draft is still open.
  assert.equal(await pc.evaluate(() => syncFixture()), 0);
  await pc.click('#saveProfile');
  await pc.waitForFunction(() => state.profile.review?.length === 2);
  assert.equal(await pc.evaluate(() => syncFixture()), 0);
  assert.equal(await phone.evaluate(() => syncFixture()), 0);
  assert.deepEqual(
    await phone
      .getByRole('textbox', { name: '复习词汇或知识点' })
      .evaluateAll((inputs) => inputs.map((input) => input.value).sort()),
    ['computer word', 'phone word'],
  );
  // Now edit the saved copy on both devices before the next sync.
  for (const [device, note] of [
    [phone, 'phone note'],
    [pc, 'computer note'],
  ]) {
    await device.evaluate(async (value) => {
      const profile = await get('profile', 'student');
      const word = value.replace('note', 'word');
      profile.review = profile.review.map((row) =>
        row.word === word ? { ...row, note: value } : row,
      );
      await put('profile', profile);
    }, note);
  }
  assert.equal(await phone.evaluate(() => syncFixture()), 0);
  assert.equal(await pc.evaluate(() => syncFixture()), 0);
  assert.equal(await phone.evaluate(() => syncFixture()), 0);
  assert.deepEqual(
    await phone.evaluate(() =>
      state.profile.review.map((row) => row.note).sort(),
    ),
    ['computer note', 'phone note'],
  );
  console.log(
    'PASS review words sync through open drafts and independent edits',
  );
  await phone.evaluate(async () => {
    await transferPdfRecords('example', 'target', 'pdf:example:xyz', [{}]);
    await syncFixture();
  });
  await pc.evaluate(() => syncFixture());
  assert.deepEqual(
    await pc.evaluate(async () => [
      !!(await get('files', 'pdf:example:xyz')),
      !!(await get('textbooks', 'pdf:example:xyz:1')),
      (await get('textbooks', 'pdf:target:xyz:1')).verificationStatus,
      await (await localAttachment('files', 'pdf:target:xyz')).blob.text(),
    ]),
    [false, false, 'parent_confirmed', 'fake pdf'],
  );
  console.log(
    'PASS moved textbook pages and lazy PDF attachments across devices',
  );
  const third = await device();
  assert.match(await unlock(third), /已同步/);
  assert.equal(await third.evaluate(() => state.profile.focus), 'RIGHT');
  assert.equal(await third.evaluate(() => state.events.length), 1);
  // Create enough small commits to exercise accelerated restore on an empty device.
  await phone.evaluate(async () => {
    const s = cloud.session;
    for (let i = 0; i < 64; i++) {
      const name = 'change-' + uid() + '.bin';
      const payload = encodeRecord({ version: 1, changes: [] });
      await testDrive.write(
        name,
        await encryptBytes(s.key, s.id + name, vaultBytes(payload)),
      );
    }
    await syncFixture();
  });
  assert.equal(
    [...drive.keys()].filter((n) => n.startsWith('snapshot-')).length,
    1,
  );
  assert.ok(
    await phone.evaluate(
      async (forbidden) => {
        const { key, id } = cloud.session;
        const names = (await testDrive.list()).filter((n) =>
          /^(change|snapshot)-/.test(n),
        );
        const local = await get('syncLocal', 'connection');
        forbidden.push(local.protectedKey);
        for (const n of names) {
          const plain = new TextDecoder().decode(
            await decryptBytes(key, id + n, await testDrive.read(n)),
          );
          if (
            forbidden.some((v) => plain.includes(v)) ||
            /"(?:shortcut|credential|prfOutput|apiKey|protectedKey|bailian|dek|kek)"\s*:/i.test(
              plain,
            )
          )
            return false;
        }
        return names.length >= 65;
      },
      [pcKey, phoneKey],
    ),
  );
  console.log(
    'PASS decrypted cloud changes and snapshot exclude local secrets',
  );
  const restored = await device();
  assert.match(await unlock(restored), /已同步/);
  assert.equal(await restored.evaluate(() => state.profile.focus), 'RIGHT');
  await phone.evaluate(async () => {
    await put(
      'learningEvents',
      eventRecord('parent_feedback', 'after snapshot'),
    );
    await syncFixture();
  });
  const last = [...drive.keys()].filter((k) => k.startsWith('change-')).at(-1);
  drive.get(last)[18] ^= 1;
  const fourth = await device();
  assert.match(await unlock(fourth), /解密失败/);
  assert.equal(
    await fourth.evaluate(async () => !!(await get('profile', 'student'))),
    false,
  );
  console.log(
    'PASS reverse replay, snapshot recovery and authenticated rejection of tampering',
  );
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
  server.close();
}
