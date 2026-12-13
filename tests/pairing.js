import assert from 'node:assert/strict';
import { fakeKey } from './local-helpers.js';
import {
  server,
  browser,
  channel,
  drive,
  problems,
  api,
  device,
  unlock,
  attach,
  connect,
  key,
  blocked,
} from './family-fixture.js';
async function click(page, id) {
  await page.click('#' + id);
  await page.waitForFunction((id) => !$(id).disabled, id);
}
async function request(p) {
  if (!(await p.isVisible('#pairReceiver'))) await p.click('#pairJoin');
  await click(p, 'pairRequest');
  assert(await p.isVisible('#pairCode'), await p.textContent('#pairStatus'));
  return p.textContent('#pairCode');
}
try {
  const unsupported = await device(false);
  await click(unsupported, 'pairCreate');
  assert((await unsupported.textContent('#pairStatus')).includes('PRF'));
  assert(await unsupported.evaluate(async () => !(await protectionHeader())));
  await unsupported.close();
  const a = await device();
  await a.click('#pairCreate');
  await a.waitForSelector('#localPasskey');
  assert(!(await a.isVisible('#localUnlockSecret')));
  await unlock(a);
  await key(a);
  assert(!(await a.isVisible('#unbindLocal')));
  await a.evaluate(async () => {
    await put('profile', { id: 'student', grade: 'paired' });
    dl = async (file, name) => {
      window.out = {
        name,
        bytes: [...new Uint8Array(await file.arrayBuffer())],
      };
    };
  });
  await a.click('#full');
  await a.waitForFunction(() => window.out);
  const backup = await a.evaluate(() => window.out);
  assert(backup.name.includes('-Passkey'));
  await attach(a);
  assert(await connect(a));
  console.log(
    'PASS',
    channel,
    'PRF-only creation, no PRF fails closed, backup and cloud connection',
  );
  const b = await device();
  // Exercise the redirect return on a completely uninitialized database, then
  // verify automatic sync after local setup without a second Connect click.
  await b.addInitScript(() => {
    const account = { username: 'fixture', homeAccountId: 'test' };
    window.msal = {
      PublicClientApplication: class {
        async initialize() {}
        async loginRedirect() {
          location.reload();
        }
        async handleRedirectPromise() {
          return sessionStorage.getItem('studio.pairing') ? { account } : null;
        }
        getAllAccounts() {
          return [account];
        }
        setActiveAccount() {}
      },
    };
    window.addEventListener('DOMContentLoaded', () => {
      graphStore = () => ({
        list: fileList,
        removePair: fileRemove,
        read: async (n) => new Blob([Uint8Array.from(await fileRead(n))]),
        write: async (n, b) =>
          fileWrite(n, [...new Uint8Array(await b.arrayBuffer())]),
      });
    });
  });
  await b.reload();
  await b.click('#pairJoin');
  await b.fill('#pairClient', '00000000-0000-0000-0000-000000000000');
  await b.click('#pairLogin');
  await b.waitForFunction(() =>
    document.getElementById('pairAccount')?.textContent.includes('fixture'),
  );
  const old = await request(b);
  await b.click('#pairCancel');
  assert(!(await b.isVisible('#pairTicket')));
  const code = await request(b);
  assert(code !== old);
  const fp = await b.textContent('#pairFingerprint');
  await a.evaluate(() => {
    cloud.account.homeAccountId = 'other';
  });
  await a.fill('#pairInput', code);
  await click(a, 'pairInspect');
  assert(!(await a.isVisible('#pairConfirm')));
  await a.evaluate(() => {
    cloud.account.homeAccountId = 'test';
    window.actualNow = Date.now;
    Date.now = () => actualNow() + 301000;
  });
  await a.fill('#pairInput', code);
  await click(a, 'pairInspect');
  assert(!(await a.isVisible('#pairConfirm')));
  await a.evaluate(() => {
    Date.now = actualNow;
  });
  assert(
    await b.evaluate(
      (c) => !JSON.stringify([localStorage, sessionStorage]).includes(c),
      code,
    ),
  );
  await a.fill('#pairInput', code);
  await click(a, 'pairInspect');
  assert(await a.isVisible('#pairConfirm'), await a.textContent('#pairReport'));
  assert.equal(await a.textContent('#pairCompare'), fp);
  await a.click('#pairReject');
  const png = await b.locator('#pairQR').screenshot();
  await a.setInputFiles('#pairPhoto', {
    name: 'qr.png',
    mimeType: 'image/png',
    buffer: png,
  });
  await a.waitForFunction(
    () => $('pairReport').textContent || !$('pairConfirm').hidden,
  );
  assert(await a.isVisible('#pairConfirm'), await a.textContent('#pairReport'));
  assert.equal(await a.textContent('#pairCompare'), fp);
  await click(a, 'pairAuthorize');
  assert(
    (await a.textContent('#pairReport')).includes('已批准'),
    await a.textContent('#pairReport'),
  );
  const name = [...drive.keys()].find((n) => n.startsWith('pair-reply-'));
  assert(name);
  const cipher = drive.get(name);
  assert.equal(cipher.length, 157);
  const modified = [...cipher];
  modified[156] ^= 1;
  drive.set(name, modified);
  await click(b, 'pairFinish');
  assert(await b.evaluate(async () => !(await protectionHeader())));
  drive.set(name, cipher);
  await a.fill('#pairInput', code);
  await click(a, 'pairInspect');
  assert(!(await a.isVisible('#pairConfirm')));
  console.log(
    'PASS',
    channel,
    'manual code, QR photo, authenticated approval, tamper and replay rejection',
  );
  await b.click('#pairFinish');
  await b.waitForSelector('#localPasskey');
  assert(!drive.has(name));
  await unlock(b);
  await blocked(b);
  assert(
    await b.evaluate(async () => {
      const h = await protectionHeader();
      const link = await get('syncLocal', 'connection');
      return (
        h.passkeyOnly &&
        !h.password &&
        !h.recovery &&
        !h.family.wrap &&
        link.family &&
        link.protectedKey &&
        !(await rawRead('protection', 'get', 'bailian'))
      );
    }),
  );
  await b.waitForFunction(
    () => cloud.session && $('cloudInfo').textContent.includes('已同步'),
  );
  assert(await b.evaluate(() => state.profile.grade === 'paired'));
  assert(
    await b.evaluate(
      async (bytes) =>
        !!(await unlockBackup(
          new Blob([new Uint8Array(bytes)]),
          localKeys.backup,
        )),
      backup.bytes,
    ),
  );
  const second = fakeKey();
  await key(b, second);
  assert(await a.evaluate(async (k) => (await access.token()) === k, api));
  for (const bytes of drive.values()) {
    for (const k of [api, second, code.replaceAll(' ', '').toLowerCase()])
      assert(!Buffer.from(bytes).includes(k));
  }
  await b.reload();
  await unlock(b);
  assert(await b.evaluate(async (k) => (await access.token()) === k, second));
  // A legacy family with a working PRF may shed its previous local wrapper
  // only after explicit confirmation. The cloud material and device key survive.
  await a.evaluate(async () => {
    const h = await protectionHeader();
    delete h.passkeyOnly;
    h.family.wrap = 'retired';
    await atomic(['protection'], (s) => s('protection').put(h, 'header'));
  });
  await a.reload();
  await unlock(a);
  assert(
    await a.evaluate(
      async (k) =>
        localHeader.passkeyOnly &&
        !localHeader.family.wrap &&
        (await access.token()) === k,
      api,
    ),
  );
  console.log(
    'PASS',
    channel,
    'wrong account, expiry, MSAL redirect simulation, automatic sync, PRF-only migration',
  );
  assert.deepEqual(problems, []);
  console.log(
    'PASS',
    channel,
    'encrypted sync and backup restore, isolated API keys and PRF unlock after reload',
  );
} finally {
  await browser.close();
  server.close();
}
