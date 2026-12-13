import assert from 'node:assert/strict';
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { once } from 'node:events';
import test from 'node:test';
import { startStudio } from './serve.js';

test('starting twice keeps the existing Studio server', async (t) => {
  const server = await startStudio(0);
  t.after(() => server.close());
  const { port } = server.address();
  assert.equal(await startStudio(port), null);
  assert.equal(server.listening, true);
});

test('a different service on the port is not reused or stopped', async (t) => {
  const other = http.createServer((req, res) => res.end('another site'));
  other.listen(0, '127.0.0.1');
  await once(other, 'listening');
  t.after(() => other.close());
  await assert.rejects(startStudio(other.address().port), /端口 .* 已被占用/);
  assert.equal(other.listening, true);
});

test('private seed rejects navigation and cross-site requests', async (t) => {
  const server = await startStudio(0);
  t.after(() => server.close());
  const url =
    'http://127.0.0.1:' + server.address().port + '/private/seed.json';
  for (const headers of [
    {},
    { 'Sec-Fetch-Site': 'cross-site', 'X-Studio-Seed': '1' },
  ]) {
    const response = await fetch(url, { headers });
    assert.equal(response.status, 404);
  }
});

test('an older preview process cannot silently bypass updated seed handling', async (t) => {
  const home = await readFile(new URL('../index.html', import.meta.url));
  const stale = http.createServer((_req, res) => res.end(home));
  stale.listen(0, '127.0.0.1');
  await once(stale, 'listening');
  t.after(() => stale.close());
  await assert.rejects(
    startStudio(stale.address().port),
    /旧版 English Studio/,
  );
  assert(stale.listening);
});
