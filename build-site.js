import { createHash } from 'node:crypto';
import {
  readFile,
  writeFile,
  mkdir,
  mkdtemp,
  lstat,
  appendFile,
} from 'node:fs/promises';
import { join } from 'node:path';
// Never scan the working directory for publishable files.
const assets = [
  'index.html',
  'sw.js',
  'manifest.webmanifest',
  'style.css',
  'LICENSE',
  'app.js',
  'classroom.js',
  'core.js',
  'mobile.js',
  'onedrive.js',
  'player.js',
  'provider.js',
  'security.js',
  'storage.js',
  'sync.js',
  'vault.js',
  'pairing.js',
  'omni-lab.js',
  'icon.svg',
  'icon-180.png',
  'icon-192.png',
  'icon-512.png',
  'vendor/qr.js',
  'vendor/jsqr.js',
  'vendor/fflate.js',
  'vendor/qr.LICENSE',
  'vendor/jsqr.LICENSE',
  'vendor/fflate.LICENSE',
  'vendor/mediabunny.min.mjs',
  'vendor/mediabunny.LICENSE',
  'vendor/msal-browser.min.js',
  'vendor/msal.LICENSE',
  'vendor/pdf.min.mjs',
  'vendor/pdf.worker.min.mjs',
  'vendor/pdfjs.LICENSE',
];
const vendorDigests = {
  'vendor/jsqr.js':
    'bc40c8a15196236b2314db0856f72ca0b49980cd5413b8c852a7349f5fee0859',
  'vendor/qr.js':
    '79ec86f82856005b1c887905cfccfcfbec3821ca61c7fd5a952faa5f778f791c',
  'vendor/fflate.js':
    '462ef8041fc970e3615a20a9dd2b2e3047a073b2da729ef4f02b634bba8b7b83',
  'vendor/mediabunny.min.mjs':
    'd531d133181dd8e93b36dff812f6a308a543b2833f1cd3a820b9e4015fe2f1ab',
  'vendor/msal-browser.min.js':
    '2b580165064a6a4ec041ebd44832299172688a23a42c3b81d65314799dba04eb',
  'vendor/pdf.min.mjs':
    '27fc2a057a00f92a4334ad06e17dbd7259912954e9fb7f76400bcca5fd190a9c',
  'vendor/pdf.worker.min.mjs':
    '1baa1844c89c80a5b2797c916e75ab29254be46d8e9cb53cb6364d7aad84be36',
};
const suspect =
  /(?:\bsk-[\w.~+/=-]{12,}|\bE[SLBF]1-[a-zA-Z0-9_+=/-]{32,}|-----BEGIN (?:[A-Z ]+ )?PRIVATE KEY-----|\b(?:github_pat_|gh[pousr]_)[\w-]{20,}|["']?(?:api[_-]?key|prfOutput|deviceKey|client_secret|protectedKey|shortcut|credential|dek|kek)["']?\s*[:=]\s*["'][\w+/=-]{24,}|["']seedVersion["']\s*:)/i;
const output = new Map();
if (!(await lstat('vendor')).isDirectory())
  throw Error('vendor 必须是本地目录');
for (const name of assets) {
  if (!(await lstat(name)).isFile()) throw Error('只允许普通文件 ' + name);
  let body = await readFile(name);
  if (name.startsWith('vendor/') && name.endsWith('js')) {
    const digest = createHash('sha256')
      .update(body.toString().replaceAll('\r\n', '\n'))
      .digest('hex');
    if (vendorDigests[name] !== digest)
      throw Error('第三方依赖校验失败 ' + name);
  }
  if (name === 'index.html') {
    const html = body.toString();
    const policy = "connect-src 'self' blob:";
    if (
      !html.includes(policy) ||
      /unsafe-inline|unsafe-eval|connect-src [^;]*\shttps:(?:\s|;)/.test(html)
    )
      throw Error('请检查发布版 CSP');
  }
  if (suspect.test(body.toString()))
    throw Error('发布检查发现疑似敏感数据，已停止构建 ' + name);
  output.set(name, body);
}
// The only permitted audio fixtures are these exact, losslessly packed synthetic clips.
for (const [name, expected] of Object.entries({
  'omni-short.bin':
    '9bca190b4b3d8a68d5e7917b1dbcece6efb46175f699521d263f25d55d9fe2d6',
  'omni-long.bin':
    '7b8fce3a07bf8ab06a49620344ed9f7f82a99d6b15a1f0bd8cf32e477d416093',
})) {
  if (!(await lstat(name)).isFile()) throw Error('请使用内置合成样本');
  const bytes = await readFile(name);
  if (createHash('sha256').update(bytes).digest('hex') !== expected)
    throw Error('合成样本校验失败 ' + name);
  output.set(name, bytes);
}
output.set('CNAME', 'study.xiaoxiac.top\n');
await mkdir('build', { recursive: true });
const dir = await mkdtemp(join('build', 'site-'));
await mkdir(join(dir, 'vendor'));
for (const [name, body] of output) await writeFile(join(dir, name), body);
if (process.env.GITHUB_OUTPUT)
  await appendFile(process.env.GITHUB_OUTPUT, 'directory=' + dir + '\n');
console.log('仅通行密钥解锁，浏览器直连百炼');
console.log('仅发布以下新目录中的文件');
console.log(dir);
