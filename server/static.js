/**
 * Minimal static file server for the web client.
 *   /            -> client/index.html
 *   /dashboard   -> client/dashboard.html (server metrics)
 *   /shared/...  -> shared/ (MCP codec used by both browser and server)
 */
import { readFile } from 'node:fs/promises';
import { extname, join, normalize, resolve, sep } from 'node:path';

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json',
};

export function createStaticHandler(rootDir) {
  const clientDir = resolve(rootDir, 'client');
  const sharedDir = resolve(rootDir, 'shared');
  const aliases = { '/': 'index.html', '/dashboard': 'dashboard.html' };

  return async function handleStatic(req, res, url) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return false;

    let base = clientDir;
    let rel = aliases[url.pathname] ?? url.pathname;
    if (rel.startsWith('/shared/')) {
      base = sharedDir;
      rel = rel.slice('/shared/'.length);
    }
    // Block path traversal such as /../../secret
    const file = resolve(base, normalize(decodeURIComponent(rel)).replace(/^([/\\])+/, ''));
    if (file !== base && !file.startsWith(base + sep)) return false;

    try {
      const data = await readFile(join(file));
      res.writeHead(200, { 'Content-Type': TYPES[extname(file)] ?? 'application/octet-stream', 'Cache-Control': 'no-cache' });
      res.end(req.method === 'HEAD' ? undefined : data);
      return true;
    } catch {
      return false;
    }
  };
}
