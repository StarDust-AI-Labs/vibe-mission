// TaskPier board — local realtime server (zero-dependency node:http).
// Modes: serves the board page + JSON API + optional live session SSE/control
// over the live task store.
// Usage: node board/server.mjs [--db <path>] [--port <n>] [--host <addr>]

import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { resolveDbPath } from '../core/src/dbpath.mjs';
import { openStore } from '../core/src/store.mjs';
import { buildBoardData } from './data.mjs';
import { createSessionHub } from './session-hub.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const PAGE = readFileSync(join(HERE, 'page.html'), 'utf8');

function parseArgs(argv) {
  const get = (flag) => {
    const i = argv.indexOf(flag);
    return i !== -1 ? argv[i + 1] : undefined;
  };
  return {
    db: get('--db'),
    port: Number(get('--port') ?? process.env.BOARD_PORT ?? 3210),
    host: get('--host') ?? '127.0.0.1',
  };
}

function parseTaskIdParam(url) {
  const raw = String(url.searchParams.get('id') ?? '').trim();
  const m = /^(?:tp-|#)?0*(\d+)$/.exec(raw);
  if (!m || Number(m[1]) <= 0) return null;
  return Number(m[1]);
}

function readJsonBody(req, maxBytes = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new Error('payload too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) return resolve({});
      try { resolve(JSON.parse(raw)); }
      catch { reject(new Error('invalid json')); }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, obj) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(obj));
}

/**
 * Build the HTTP server against a store (and optional live sessionHub).
 * Exported for tests and embedding.
 * @param {import('../core/src/store.mjs').Store} store
 * @param {{ sessionHub?: ReturnType<typeof createSessionHub> }} [opts]
 */
export function createBoardServer(store, opts = {}) {
  const sessionHub = opts.sessionHub ?? createSessionHub();

  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');

    if (url.pathname === '/api/board') {
      sendJson(res, 200, buildBoardData(store));
      return;
    }

    if (url.pathname === '/api/task') {
      const id = parseTaskIdParam(url);
      if (!id) { sendJson(res, 400, { error: 'invalid id' }); return; }
      const task = store.getTask(id);
      if (!task) { sendJson(res, 404, { error: 'not found' }); return; }
      sendJson(res, 200, {
        task,
        events: store.listEvents(task.id, 50),
        live: sessionHub.getState(task.id),
      });
      return;
    }

    if (url.pathname === '/api/task/stream' && req.method === 'GET') {
      const id = parseTaskIdParam(url);
      if (!id) { sendJson(res, 400, { error: 'invalid id' }); return; }
      const task = store.getTask(id);
      if (!task) { sendJson(res, 404, { error: 'not found' }); return; }

      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
      });
      const writeEvent = (name, data) => {
        if (!res.writableEnded) res.write(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`);
      };
      writeEvent('init', {
        task,
        events: store.listEvents(task.id, 50),
        live: sessionHub.getState(task.id),
      });

      const unsub = sessionHub.subscribe(task.id, (ev) => writeEvent('live', ev));
      const keepalive = setInterval(() => {
        if (!res.writableEnded) res.write(': keepalive\n\n');
      }, 15_000);
      req.on('close', () => {
        clearInterval(keepalive);
        unsub();
      });
      return;
    }

    if (url.pathname === '/api/task/send' && req.method === 'POST') {
      const id = parseTaskIdParam(url);
      if (!id) { sendJson(res, 400, { error: 'invalid id' }); return; }
      const task = store.getTask(id);
      if (!task) { sendJson(res, 404, { error: 'not found' }); return; }
      let body;
      try { body = await readJsonBody(req); }
      catch (e) { sendJson(res, 400, { error: e.message }); return; }
      const message = typeof body.message === 'string' ? body.message.trim() : '';
      if (!message) { sendJson(res, 400, { error: 'message is required' }); return; }

      const result = await sessionHub.send(task.id, message);
      if (result.ok) {
        store.appendEvent(task.id, 'session_message', 'board-user', { message });
      }
      sendJson(res, result.status, { ok: result.ok, message: result.message });
      return;
    }

    if (url.pathname === '/api/task/interrupt' && req.method === 'POST') {
      const id = parseTaskIdParam(url);
      if (!id) { sendJson(res, 400, { error: 'invalid id' }); return; }
      const task = store.getTask(id);
      if (!task) { sendJson(res, 404, { error: 'not found' }); return; }

      const result = await sessionHub.interrupt(task.id);
      if (result.ok) {
        store.appendEvent(task.id, 'session_interrupt', 'board-user', { reason: 'user interrupted from board' });
      }
      sendJson(res, result.status, { ok: result.ok, message: result.message });
      return;
    }

    if (url.pathname === '/' || url.pathname === '/index.html') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(PAGE.replace('/*__BOOT__*/null', '{mode:"api"}'));
      return;
    }

    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('not found');
  });

  server.sessionHub = sessionHub;
  return server;
}

export function main(argv = process.argv.slice(2)) {
  const { db: dbFlag, port, host } = parseArgs(argv);
  const dbPath = dbFlag ?? resolveDbPath();
  const store = openStore(dbPath);
  const server = createBoardServer(store);
  server.listen(port, host, () => {
    const actual = server.address().port;
    console.log(`TaskPier board: http://${host}:${actual}  (db: ${dbPath})`);
  });
  const shutdown = () => {
    try { server.sessionHub.close(); } catch { /* noop */ }
    try { store.close(); } catch { /* noop */ }
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
