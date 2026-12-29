'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const zlib = require('node:zlib');
const { execFile } = require('node:child_process');
const { pipeline } = require('node:stream/promises');
const { t } = require('./i18n');
const { decompressXz } = require('./xz');

// Toolchain archives are large. Everything here streams to disk instead of
// buffering whole members, and rejects names that would escape the destination.

function entryTarget(destination, name) {
  const normalized = String(name).replace(/\\/g, '/').replace(/^\.\/+/, '');
  if (!normalized) throw new Error(`Archive entry has an empty name`);
  if (normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized)) throw new Error(`Archive entry uses an absolute path: ${name}`);
  const target = path.resolve(destination, normalized);
  const relative = path.relative(destination, target);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) throw new Error(`Archive entry escapes the destination: ${name}`);
  return target;
}

async function createSymlink(target, linkTarget) {
  await fsp.rm(target, { force: true }).catch(() => {});
  try { await fsp.symlink(linkTarget, target); return true; }
  catch (error) { if (process.platform === 'win32') return false; throw error; }
}

async function readAt(handle, position, length) {
  if (!length) return Buffer.alloc(0);
  const buffer = Buffer.alloc(length);
  let read = 0;
  while (read < length) {
    const result = await handle.read(buffer, read, length - read, position + read);
    if (!result.bytesRead) break;
    read += result.bytesRead;
  }
  return read === length ? buffer : buffer.subarray(0, read);
}

const ZIP_EOCD = 0x06054b50;
const ZIP_CENTRAL = 0x02014b50;
const ZIP_LOCAL = 0x04034b50;

async function extractZip(archive, destination, { onProgress } = {}) {
  const handle = await fsp.open(archive, 'r');
  try {
    const { size } = await handle.stat();
    const tailLength = Math.min(size, 22 + 0xffff);
    const tail = await readAt(handle, size - tailLength, tailLength);
    let eocd = -1;
    for (let index = tail.length - 22; index >= 0; index--) if (tail.readUInt32LE(index) === ZIP_EOCD) { eocd = index; break; }
    if (eocd < 0) throw new Error('Not a valid zip archive');
    const count = tail.readUInt16LE(eocd + 10);
    const directorySize = tail.readUInt32LE(eocd + 12);
    const directoryOffset = tail.readUInt32LE(eocd + 16);
    if (directorySize === 0xffffffff || directoryOffset === 0xffffffff) throw new Error('ZIP64 archives are not supported');
    const directory = await readAt(handle, directoryOffset, directorySize);
    let cursor = 0;
    let processed = 0;
    for (let index = 0; index < count; index++) {
      if (directory.readUInt32LE(cursor) !== ZIP_CENTRAL) throw new Error('Invalid zip central directory');
      const madeBy = directory.readUInt16LE(cursor + 4);
      const flags = directory.readUInt16LE(cursor + 8);
      const method = directory.readUInt16LE(cursor + 10);
      const compressedSize = directory.readUInt32LE(cursor + 20);
      const uncompressedSize = directory.readUInt32LE(cursor + 24);
      const nameLength = directory.readUInt16LE(cursor + 28);
      const extraLength = directory.readUInt16LE(cursor + 30);
      const commentLength = directory.readUInt16LE(cursor + 32);
      const externalAttributes = directory.readUInt32LE(cursor + 38);
      const localOffset = directory.readUInt32LE(cursor + 42);
      const name = directory.toString('utf8', cursor + 46, cursor + 46 + nameLength);
      cursor += 46 + nameLength + extraLength + commentLength;
      if (compressedSize === 0xffffffff || uncompressedSize === 0xffffffff || localOffset === 0xffffffff) throw new Error('ZIP64 archives are not supported');
      if (flags & 1) throw new Error('Encrypted zip entries are not supported');
      if (name.startsWith('__MACOSX/') || /(^|\/)\.DS_Store$/.test(name)) continue;
      if (!name.replace(/\\/g, '/').replace(/^\.\/+/, '')) continue;
      const target = entryTarget(destination, name);
      const unixMode = (madeBy >> 8) === 3 ? (externalAttributes >>> 16) : 0;
      if (name.endsWith('/') || (unixMode & 0o170000) === 0o040000) { await fsp.mkdir(target, { recursive: true }); continue; }
      const header = await readAt(handle, localOffset, 30);
      if (header.length < 30 || header.readUInt32LE(0) !== ZIP_LOCAL) throw new Error('Invalid zip local header');
      const dataStart = localOffset + 30 + header.readUInt16LE(26) + header.readUInt16LE(28);
      await fsp.mkdir(path.dirname(target), { recursive: true });
      if ((unixMode & 0o170000) === 0o120000) {
        const encoded = await readAt(handle, dataStart, compressedSize);
        const linkTarget = method === 0 ? encoded.toString('utf8') : zlib.inflateRawSync(encoded).toString('utf8');
        await createSymlink(target, linkTarget);
        continue;
      }
      if (method === 0) await fsp.writeFile(target, await readAt(handle, dataStart, compressedSize));
      else if (method === 8) {
        if (!compressedSize) await fsp.writeFile(target, Buffer.alloc(0));
        else await pipeline(
          fs.createReadStream(archive, { start: dataStart, end: dataStart + compressedSize - 1 }),
          zlib.createInflateRaw(),
          fs.createWriteStream(target)
        );
      } else throw new Error(`Unsupported zip compression method ${method}`);
      if (unixMode) await fsp.chmod(target, unixMode & 0o777).catch(() => {});
      processed += uncompressedSize;
      onProgress?.({ processed });
    }
  } finally { await handle.close(); }
}

class ByteReader {
  constructor(stream) { this.iterator = stream[Symbol.asyncIterator](); this.buffers = []; this.length = 0; this.ended = false; }
  async fill(wanted) {
    while (this.length < wanted && !this.ended) {
      const { value, done } = await this.iterator.next();
      if (done) { this.ended = true; break; }
      if (value?.length) { this.buffers.push(value); this.length += value.length; }
    }
  }
  async read(wanted) {
    await this.fill(wanted);
    if (!this.length) return null;
    const size = Math.min(wanted, this.length);
    const output = Buffer.allocUnsafe(size);
    let offset = 0;
    while (offset < size) {
      const head = this.buffers[0];
      const take = Math.min(head.length, size - offset);
      head.copy(output, offset, 0, take);
      offset += take;
      if (take === head.length) this.buffers.shift(); else this.buffers[0] = head.subarray(take);
    }
    this.length -= size;
    return output;
  }
  async skip(bytes) {
    let remaining = bytes;
    while (remaining > 0) {
      const chunk = await this.read(Math.min(remaining, 1 << 20));
      if (!chunk) throw new Error('Truncated archive');
      remaining -= chunk.length;
    }
  }
}

function headerString(header, start, length) {
  const end = header.indexOf(0, start);
  const slice = header.subarray(start, end === -1 || end > start + length ? start + length : end);
  return slice.toString('utf8').trim();
}

function headerNumber(header, start, length) {
  if (header[start] & 0x80) {
    let value = 0;
    for (let index = start + 1; index < start + length; index++) value = value * 256 + header[index];
    return value;
  }
  const text = header.subarray(start, start + length).toString('ascii').replace(/[^0-7]/g, '');
  return text ? parseInt(text, 8) : 0;
}

function parsePax(buffer) {
  const records = {};
  let offset = 0;
  while (offset < buffer.length) {
    const space = buffer.indexOf(0x20, offset);
    if (space < 0) break;
    const length = Number.parseInt(buffer.toString('ascii', offset, space), 10);
    if (!Number.isFinite(length) || length <= 0 || offset + length > buffer.length) break;
    const record = buffer.toString('utf8', space + 1, offset + length - 1);
    const equals = record.indexOf('=');
    if (equals > 0) records[record.slice(0, equals)] = record.slice(equals + 1);
    offset += length;
  }
  return records;
}

const padding = size => (512 - (size % 512)) % 512;

async function extractTarStream(readerSource, destination, { onProgress } = {}) {
  const reader = new ByteReader(readerSource);
  let pendingName = '';
  let pendingLink = '';
  let pendingPax = null;
  let globalPax = {};
  const links = [];
  const hardlinks = [];
  let processed = 0;
  try {
    for (;;) {
      const header = await reader.read(512);
      if (!header || header.length < 512) break;
      if (header.every(byte => byte === 0)) break;
      const type = String.fromCharCode(header[156] || 0x30);
      const size = headerNumber(header, 124, 12);
      const mode = headerNumber(header, 100, 8);
      let name = headerString(header, 0, 100);
      let linkname = headerString(header, 157, 100);
      if (headerString(header, 257, 6).startsWith('ustar')) {
        const prefix = headerString(header, 345, 155);
        if (prefix) name = `${prefix}/${name}`;
      }
      if (type === 'x' || type === 'g') {
        const data = await reader.read(size);
        if (!data || data.length < size) throw new Error('Truncated archive');
        const records = parsePax(data);
        await reader.skip(padding(size));
        if (type === 'g') globalPax = { ...globalPax, ...records };
        else pendingPax = records;
        continue;
      }
      if (type === 'L' || type === 'K') {
        const data = await reader.read(size);
        if (!data || data.length < size) throw new Error('Truncated archive');
        const value = data.toString('utf8').replace(/\0+$/, '');
        await reader.skip(padding(size));
        if (type === 'L') pendingName = value; else pendingLink = value;
        continue;
      }
      const pax = pendingPax ? { ...globalPax, ...pendingPax } : globalPax;
      pendingPax = null;
      const entryName = pendingName || pax.path || name;
      const entryLink = pendingLink || pax.linkpath || linkname;
      pendingName = ''; pendingLink = '';
      if (!entryName.replace(/\\/g, '/').replace(/^\.\/+/, '')) { await reader.skip(size + padding(size)); continue; }
      const target = entryTarget(destination, entryName);
      const handleData = async () => {
        const file = await fsp.open(target, 'w');
        try {
          let remaining = size;
          while (remaining > 0) {
            const chunk = await reader.read(Math.min(remaining, 1 << 20));
            if (!chunk) throw new Error(`Truncated archive entry: ${entryName}`);
            await file.write(chunk);
            remaining -= chunk.length;
            processed += chunk.length;
            onProgress?.({ processed });
          }
        } finally { await file.close(); }
        await reader.skip(padding(size));
        if (mode) await fsp.chmod(target, mode & 0o777).catch(() => {});
      };
      if (type === '0' || type === '\0' || type === '7') {
        await fsp.mkdir(path.dirname(target), { recursive: true });
        await handleData();
        processed += padding(size);
      } else if (type === '5') {
        await fsp.mkdir(target, { recursive: true });
        if (mode) await fsp.chmod(target, mode & 0o777).catch(() => {});
        await reader.skip(size + padding(size));
      } else if (type === '2') {
        links.push({ target, link: entryLink });
        await reader.skip(size + padding(size));
      } else if (type === '1') {
        hardlinks.push({ target, link: entryLink });
        await reader.skip(size + padding(size));
      } else {
        await reader.skip(size + padding(size));
      }
    }
    await reader.skip(0);
    for (const { target, link } of links) {
      await fsp.mkdir(path.dirname(target), { recursive: true });
      const created = await createSymlink(target, link);
      if (!created) await fsp.writeFile(target, `Symlink to ${link}\n`).catch(() => {});
    }
    for (const { target, link } of hardlinks) {
      const sourceFile = entryTarget(destination, link);
      await fsp.mkdir(path.dirname(target), { recursive: true });
      await fsp.link(sourceFile, target).catch(async () => { await fsp.copyFile(sourceFile, target).catch(() => {}); });
    }
  } finally {
    if (typeof readerSource.destroy === 'function') readerSource.destroy();
    else if (typeof readerSource.return === 'function') await readerSource.return().catch(() => {});
  }
}

async function extractTarGz(archive, destination, options = {}) {
  const source = fs.createReadStream(archive);
  const gunzip = zlib.createGunzip();
  source.on('error', error => gunzip.destroy(error));
  source.pipe(gunzip);
  try {
    await extractTarStream(gunzip, destination, options);
  } finally {
    gunzip.destroy();
    source.destroy();
  }
}

async function flattenSingleRoot(directory) {
  const entries = await fsp.readdir(directory, { withFileTypes: true });
  if (entries.length !== 1 || !entries[0].isDirectory()) return;
  const root = path.join(directory, entries[0].name);
  const children = await fsp.readdir(root);
  if (!children.length) { await fsp.rmdir(root); return; }
  if (children.some(child => entries.some(entry => entry.name === child))) return;
  for (const child of children) await fsp.rename(path.join(root, child), path.join(directory, child));
  await fsp.rmdir(root);
}

function runTarProcess(executable, args, timeout) {
  return new Promise((resolve, reject) => {
    execFile(executable, args, { windowsHide: true, timeout, maxBuffer: 64 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) {
        const detail = String(stderr || stdout || error.message).trim().split(/\r?\n/).filter(Boolean).slice(-1)[0];
        reject(new Error(detail || error.message));
        return;
      }
      resolve(String(stdout || ''));
    });
  });
}

// GNU/bsdtar on Linux and macOS is much faster than a JavaScript decoder, so
// use it when it can handle xz. Windows' bundled bsdtar lacks liblzma and fails
// with `unable to run program "xz -d -qq"`, so Windows always uses the built-in
// decoder below (which also serves as the fallback elsewhere).
async function extractTarXzWithSystemTar(archive, destination, { onProgress } = {}) {
  const candidates = [...new Set([process.env.HPM_SDK_TAR, 'tar'].filter(Boolean))];
  let lastError;
  for (const executable of candidates) {
    for (const compressionFlag of ['', 'J']) {
      let listing;
      try { listing = await runTarProcess(executable, [`-t${compressionFlag}f`, archive], 120000); }
      catch (error) { lastError = error; continue; }
      const names = listing.split(/\r?\n/).map(name => name.replace(/\\/g, '/').replace(/^\.\/+/, '')).filter(Boolean);
      for (const name of names) {
        if (name.startsWith('__MACOSX/') || /(^|\/)\.DS_Store$/.test(name)) continue;
        entryTarget(destination, name);
      }
      onProgress?.({});
      try { await runTarProcess(executable, [`-x${compressionFlag}f`, archive, '-C', destination], 600000); }
      catch (error) { lastError = error; continue; }
      return;
    }
  }
  throw lastError || new Error('tar is not available');
}

// .txz/.tar.xz fallback uses the in-process XZ decoder so Windows does not
// depend on an xz binary that the bundled bsdtar cannot run. Entry names are
// validated before extraction so nothing can land outside the destination.
async function extractTarXz(archive, destination, options = {}) {
  if (process.platform !== 'win32') {
    try { await extractTarXzWithSystemTar(archive, destination, options); return; }
    catch (error) { if (/escapes the destination|absolute path/.test(error.message)) throw error; }
  }
  try {
    await extractTarStream(decompressXz(archive, options), destination, options);
  } catch (error) {
    throw new Error(t("无法解压 {0}：{1}", path.basename(archive), error.message || String(error)));
  }
}

async function extractArchive(archive, destination, options = {}) {
  await fsp.mkdir(destination, { recursive: true });
  const name = archive.toLowerCase();
  if (name.endsWith('.zip')) await extractZip(archive, destination, options);
  else if (name.endsWith('.tar.gz') || name.endsWith('.tgz')) await extractTarGz(archive, destination, options);
  else if (name.endsWith('.tar.xz') || name.endsWith('.txz')) await extractTarXz(archive, destination, options);
  else throw new Error(`Unsupported archive type: ${archive}`);
  await flattenSingleRoot(destination);
}

module.exports = { extractArchive, extractZip, extractTarGz, extractTarXz, flattenSingleRoot };
