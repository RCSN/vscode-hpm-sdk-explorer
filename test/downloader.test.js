'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { downloadFile } = require('../src/downloader');

async function serve(t, handler) {
  const server = http.createServer(handler);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  return `http://127.0.0.1:${server.address().port}`;
}

async function workspace(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'hpm-download-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return root;
}

test('download follows redirects, streams to disk and reports byte progress', async t => {
  const root = await workspace(t);
  const payload = Buffer.alloc(256 * 1024, 7);
  const headers = [];
  const base = await serve(t, (request, response) => {
    headers.push(request.headers);
    if (request.url === '/redirect') { response.writeHead(302, { Location: '/payload' }); response.end(); return; }
    if (request.url === '/payload') { response.writeHead(200, { 'Content-Length': payload.length }); response.end(payload); return; }
    response.writeHead(404); response.end('missing');
  });
  const target = path.join(root, 'nested', 'archive.bin');
  const progress = [];
  const result = await downloadFile(`${base}/redirect`, target, { onProgress: value => progress.push(value) });
  assert.equal(result.bytes, payload.length);
  assert.equal((await fs.readFile(target)).length, payload.length);
  assert.equal(progress.at(-1).total, payload.length);
  assert.ok(progress.at(-1).received === payload.length);
  assert.match(headers[0]['user-agent'], /^HPM-SDK-Explorer\//);
  await assert.rejects(fs.access(`${target}.part`));
});

test('download failures remove the partial file and surface the HTTP status', async t => {
  const root = await workspace(t);
  const base = await serve(t, (_request, response) => { response.writeHead(404); response.end('missing'); });
  const target = path.join(root, 'missing.bin');
  await assert.rejects(downloadFile(`${base}/missing`, target), /HTTP 404/);
  await assert.rejects(fs.access(target));
  await assert.rejects(fs.access(`${target}.part`));
});

test('download obeys an AbortSignal', async t => {
  const root = await workspace(t);
  const base = await serve(t, (_request, response) => {
    response.writeHead(200, { 'Content-Length': 1024 * 1024 });
    response.write(Buffer.alloc(1024));
  });
  const controller = new AbortController();
  const targets = path.join(root, 'aborted.bin');
  const promise = downloadFile(`${base}/slow`, targets, { signal: controller.signal, timeout: 5000 });
  setTimeout(() => controller.abort(), 20);
  await assert.rejects(promise, /aborted/i);
  await assert.rejects(fs.access(`${targets}.part`));
});
