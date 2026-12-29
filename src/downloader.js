'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const http = require('node:http');
const https = require('node:https');
const path = require('node:path');
const { pipeline } = require('node:stream/promises');
const { version } = require('../package.json');

const USER_AGENT = `HPM-SDK-Explorer/${version}`;

function createRequest(url, headers) {
  const client = url.protocol === 'http:' ? http : https;
  return client.get(url, { headers: { 'User-Agent': USER_AGENT, Accept: 'application/octet-stream', ...headers } });
}

function fetch(url, headers, redirects) {
  return new Promise((resolve, reject) => {
    const request = createRequest(url, headers);
    request.on('error', reject);
    request.on('response', response => {
      if ([301, 302, 303, 307, 308].includes(response.statusCode) && response.headers.location) {
        response.resume();
        if (redirects <= 0) { reject(new Error('Too many redirects')); return; }
        let next;
        try { next = new URL(response.headers.location, url); } catch { reject(new Error(`Invalid redirect location: ${response.headers.location}`)); return; }
        resolve(fetch(next, headers, redirects - 1));
        return;
      }
      if (response.statusCode !== 200) {
        response.resume();
        reject(new Error(`HTTP ${response.statusCode} ${response.statusMessage || ''}`.trim()));
        return;
      }
      resolve(response);
    });
  });
}

/**
 * Streams a URL to `destination` and reports byte progress. The partial file is
 * removed when the transfer fails, so callers never see half an archive.
 */
async function downloadFile(source, destination, { onProgress, signal, headers = {}, timeout = 60000, maxRedirects = 8 } = {}) {
  if (signal?.aborted) throw new Error('Download aborted');
  const url = new URL(source);
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error(`Unsupported URL: ${source}`);
  await fsp.mkdir(path.dirname(destination), { recursive: true });
  const partial = `${destination}.part`;
  let response;
  try {
    response = await fetch(url, headers, maxRedirects);
    if (signal?.aborted) { response.destroy(); throw new Error('Download aborted'); }
    const total = Number(response.headers['content-length']) || 0;
    let received = 0;
    const abort = () => response.destroy(new Error('Download aborted'));
    signal?.addEventListener('abort', abort, { once: true });
    response.on('data', chunk => {
      received += chunk.length;
      onProgress?.({ received, total });
    });
    const socket = response.socket;
    const onTimeout = () => response.destroy(new Error('Download timed out'));
    socket?.setTimeout(timeout, onTimeout);
    try { await pipeline(response, fs.createWriteStream(partial)); }
    finally { socket?.setTimeout(0); socket?.removeListener('timeout', onTimeout); signal?.removeEventListener('abort', abort); }
    if (total && received !== total) throw new Error(`Incomplete download: ${received}/${total} bytes`);
    await fsp.rename(partial, destination);
    return { bytes: received, total };
  } catch (error) {
    await fsp.rm(partial, { force: true }).catch(() => {});
    throw error;
  }
}

/**
 * Fetches and parses a small JSON document, following redirects like downloadFile.
 */
async function fetchJson(source, { headers = {}, timeout = 30000, maxRedirects = 8, maxBytes = 4 * 1024 * 1024 } = {}) {
  const url = new URL(source);
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error(`Unsupported URL: ${source}`);
  const response = await fetch(url, { Accept: 'application/json', ...headers }, maxRedirects);
  const chunks = [];
  let total = 0;
  const onTimeout = () => response.destroy(new Error('Request timed out'));
  response.socket?.setTimeout(timeout, onTimeout);
  try {
    for await (const chunk of response) {
      total += chunk.length;
      if (total > maxBytes) throw new Error(`Response too large: ${source}`);
      chunks.push(chunk);
    }
  } finally {
    response.socket?.setTimeout(0);
    response.socket?.removeListener('timeout', onTimeout);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

module.exports = { downloadFile, fetchJson, USER_AGENT };
