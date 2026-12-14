import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
export function serve(port = 0, seed = false) {
  const server = http.createServer(async (req, res) => {
    const path = req.url.split('?')[0].slice(1) || 'index.html';
    if (
      !/^(index\.html|(?:core|sw|provider|storage|app|classroom|player|mobile|sync|onedrive|security|vault|pairing|omni-lab)\.js|omni-(short|long)\.bin|style\.css|manifest\.webmanifest|icon\.svg|icon-(?:180|192|512)\.png|vendor\/[\w.-]+\.(mjs|js))$/.test(
        path,
      ) &&
      !(
        seed &&
        req.method === 'GET' &&
        req.headers['sec-fetch-site'] === 'same-origin' &&
        req.headers['x-studio-seed'] === '1' &&
        path === 'private/seed.json' &&
        ['127.0.0.1', 'localhost'].includes(req.headers.host.split(':')[0])
      )
    )
      return res.writeHead(404).end();
    try {
      const body = await readFile(new URL('../' + path, import.meta.url));
      const type = {
        html: 'text/html',
        bin: 'application/octet-stream',
        css: 'text/css',
        js: 'text/javascript',
        mjs: 'text/javascript',
        svg: 'image/svg+xml',
        png: 'image/png',
        webmanifest: 'application/manifest+json',
        json: 'application/json',
      }[path.split('.').pop()];
      res.writeHead(200, {
        'Content-Type': type + '; charset=utf-8',
        'Cache-Control': 'no-store',
        'Cross-Origin-Resource-Policy': 'same-origin',
        'X-Content-Type-Options': 'nosniff',
      });
      res.end(body);
    } catch {
      res.writeHead(404).end();
    }
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      server.off('error', reject);
      resolve(server);
    });
  });
}

export async function startStudio(port = 4173) {
  try {
    return await serve(port, true);
  } catch (error) {
    if (error.code !== 'EADDRINUSE') throw error;
    // Keep the same origin so the browser can access the existing IndexedDB.
    const url = 'http://127.0.0.1:' + port + '/';
    const matches = await fetch(url, {
      redirect: 'error',
      signal: AbortSignal.timeout(2500),
    })
      .then(async (response) => {
        if (!response.ok) return false;
        const home = await readFile(new URL('../index.html', import.meta.url));
        if (!home.equals(Buffer.from(await response.arrayBuffer())))
          return false;
        return response.headers.get('cross-origin-resource-policy') ===
          'same-origin'
          ? 'current'
          : 'previous';
      })
      .catch(() => false);
    if (matches === 'previous')
      throw Error(
        '检测到旧版 English Studio 本机服务，请在原启动窗口按 Ctrl+C，再运行 npm start。无需清除浏览器数据。',
      );
    if (matches === 'current') return null;
    throw new Error(
      `端口 ${port} 已被占用，无法确认是当前 English Studio。请检查占用程序后重试。`,
      { cause: error },
    );
  }
}
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  try {
    const server = await startStudio();
    console.log(
      server
        ? 'English Studio 已启动，请保持此窗口打开。'
        : 'English Studio 已在运行，无需重复启动。',
    );
    console.log(
      '请打开 http://localhost:4173/ （与 127.0.0.1 的浏览器数据库相互独立）',
    );
  } catch (error) {
    console.error('English Studio 启动失败。' + error.message);
    process.exitCode = 1;
  }
}
