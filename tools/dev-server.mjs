/**
 * Run the real app locally with Firebase stubbed out, for clicking around.
 *
 *   node tools/dev-server.mjs [port]      then open http://localhost:4190
 *
 * tools/test-app.mjs swaps the Firebase modules at the network layer, which
 * needs Playwright. This does the same job with an import map injected into
 * index.html, so it works in any ordinary browser: you are signed in as a test
 * tutor and slips are kept in memory (window.__FIRESTORE), gone on reload.
 * Nothing here is part of the deployed app.
 */
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { APP_STUB, AUTH_STUB, FIRESTORE_STUB } from './firebase-stub.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.argv[2]) || 4190;
const FB = 'https://www.gstatic.com/firebasejs/11.6.1';

const STUBS = {
  '/__stub/firebase-app.js': APP_STUB,
  '/__stub/firebase-auth.js': AUTH_STUB,
  '/__stub/firebase-firestore.js': FIRESTORE_STUB,
};

const IMPORT_MAP = '<script type="importmap">' + JSON.stringify({
  imports: {
    [FB + '/firebase-app.js']: '/__stub/firebase-app.js',
    [FB + '/firebase-auth.js']: '/__stub/firebase-auth.js',
    [FB + '/firebase-firestore.js']: '/__stub/firebase-firestore.js',
  },
}) + '</script>';

const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'application/javascript', '.mjs': 'application/javascript',
  '.css': 'text/css', '.pdf': 'application/pdf', '.png': 'image/png', '.jpg': 'image/jpeg',
  '.json': 'application/json',
};

http.createServer((req, res) => {
  const url = decodeURIComponent(req.url.split('?')[0]);
  if (STUBS[url]) {
    res.writeHead(200, { 'Content-Type': 'application/javascript', 'Cache-Control': 'no-store' });
    res.end(STUBS[url]);
    return;
  }

  const rel = url.replace(/^\/+/, '') || 'index.html';
  const file = path.join(ROOT, rel);
  if (!file.startsWith(ROOT) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
    res.writeHead(404); res.end('not found'); return;
  }
  let body = fs.readFileSync(file);
  if (rel === 'index.html') {
    // The map has to come before the first module script to take effect.
    body = Buffer.from(String(body).replace('<head>', '<head>\n  ' + IMPORT_MAP));
  }
  res.writeHead(200, {
    'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}).listen(PORT, () => console.log('TLC dev server (stubbed Firebase) on http://localhost:' + PORT));
