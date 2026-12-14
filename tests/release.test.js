import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  mkdtempSync,
  cpSync,
  readFileSync,
  readdirSync,
  appendFileSync,
  writeFileSync,
  rmSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';

test('Pages release allowlist, CSP, credential scanner and dependency integrity', (t) => {
  const work = mkdtempSync(join(tmpdir(), 'studio-release-'));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const build = (cwd, issuer = '') =>
    spawnSync(process.execPath, [resolve('build-site.js')], {
      cwd,
      encoding: 'utf8',
      env: { ...process.env, GITHUB_OUTPUT: '', STUDIO_ISSUER: issuer },
    });
  // Only copy the public output. Never load the real private folder.
  const baseline = build(process.cwd());
  assert.equal(baseline.status, 0, baseline.stderr);
  const output = baseline.stdout.trim().split(/\r?\n/).at(-1);
  assert.match(output, /^build[\\/]site-[\w-]+$/);
  cpSync(output, work, { recursive: true });
  const files = readdirSync(work, { recursive: true });
  assert.ok(
    !files.some((f) =>
      /issuer|tests|private|\.env|\.enc|seed\.json|\.map/.test(f),
    ),
  );
  assert.equal(
    readFileSync(join(work, 'CNAME'), 'utf8').trim(),
    'study.xiaoxiac.top',
  );
  const html = readFileSync(join(work, 'index.html'), 'utf8');
  assert.doesNotMatch(
    html,
    /studio-issuer|localUnlockSecret|familySetup|authLogin|cloudPassword|quickLogin/,
  );
  assert.match(html, /script-src 'self';/);
  assert.doesNotMatch(
    html,
    /unsafe-inline|unsafe-eval|<script[^>]*src="https?:/,
  );
  const fake = 'sk-' + randomBytes(24).toString('hex');
  writeFileSync(join(work, '.env'), fake);
  const optional = build(work, 'https://issuer.example.com');
  assert.equal(optional.status, 0, optional.stderr);
  const extra = join(work, optional.stdout.trim().split(/\r?\n/).at(-1));
  assert.equal(readFileSync(join(extra, 'index.html'), 'utf8'), html);
  assert.ok(!readdirSync(extra).includes('.env'));
  const app = join(work, 'app.js'),
    clean = readFileSync(app);
  for (const sample of [
    fake,
    fake.slice(0, 7) + '.~+/' + fake.slice(7) + '==',
    'EF1-' + randomBytes(32).toString('base64url') + '.abcdef',
    'EL1-' + randomBytes(32).toString('base64url'),
    JSON.stringify({ prfOutput: randomBytes(32).toString('base64') }),
  ]) {
    appendFileSync(app, '\n// ' + sample);
    const failed = build(work);
    assert.notEqual(failed.status, 0);
    assert.match(failed.stderr, /敏感数据/);
    assert.ok(!(failed.stdout + failed.stderr).includes(sample));
    writeFileSync(app, clean);
  }
  const sample = join(work, 'omni-short.bin');
  const original = readFileSync(sample);
  appendFileSync(sample, 'tampered');
  assert.match(build(work).stderr, /合成样本校验失败/);
  writeFileSync(sample, original);
  appendFileSync(join(work, 'vendor', 'fflate.js'), '\n// altered');
  assert.match(build(work).stderr, /依赖校验失败/);
});
