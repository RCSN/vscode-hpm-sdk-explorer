'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { extractArchive, flattenSingleRoot } = require('../src/archive');
const { decompressXz } = require('../src/xz');
const { buildTarGz, buildZip } = require('./archive-fixtures');

async function workspace(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'hpm-archive-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return root;
}

test('tar.gz extraction flattens a single root, restores modes and creates symlinks', async t => {
  const root = await workspace(t);
  const archive = path.join(root, 'toolchain.tar.gz');
  await fs.writeFile(archive, buildTarGz([
    { name: './', type: '5', mode: 0o755 },
    { name: './rv32imac-toolchain/', type: '5', mode: 0o755 },
    { name: './rv32imac-toolchain/bin/riscv32-unknown-elf-gcc', mode: 0o755, data: '#!/bin/sh\necho gcc\n' },
    { name: './rv32imac-toolchain/bin/compiler-link', type: '2', link: 'riscv32-unknown-elf-gcc' },
    { name: './rv32imac-toolchain/lib/data.txt', mode: 0o644, data: 'payload' }
  ]));
  const destination = path.join(root, 'installed');
  await extractArchive(archive, destination);
  const compiler = path.join(destination, 'bin', 'riscv32-unknown-elf-gcc');
  assert.equal(await fs.readFile(compiler, 'utf8'), '#!/bin/sh\necho gcc\n');
  assert.equal(await fs.readFile(path.join(destination, 'lib', 'data.txt'), 'utf8'), 'payload');
  if (process.platform !== 'win32') {
    assert.ok((await fs.stat(compiler)).mode & 0o111);
    assert.equal(await fs.readlink(path.join(destination, 'bin', 'compiler-link')), 'riscv32-unknown-elf-gcc');
  }
});

test('zip extraction supports stored and deflated entries with an empty destination', async t => {
  const root = await workspace(t);
  const archive = path.join(root, 'ninja.zip');
  await fs.writeFile(archive, buildZip([
    { name: 'bin/ninja', mode: 0o100755, data: 'binary-ninja' },
    { name: 'share/readme.txt', method: 0, data: 'stored text' }
  ]));
  const destination = path.join(root, 'ninja');
  await extractArchive(archive, destination);
  assert.equal(await fs.readFile(path.join(destination, 'bin', 'ninja'), 'utf8'), 'binary-ninja');
  assert.equal(await fs.readFile(path.join(destination, 'share', 'readme.txt'), 'utf8'), 'stored text');
  if (process.platform !== 'win32') assert.ok((await fs.stat(path.join(destination, 'bin', 'ninja'))).mode & 0o111);
});

test('archive entries cannot escape the destination', async t => {
  const root = await workspace(t);
  const tar = path.join(root, 'evil.tar.gz');
  await fs.writeFile(tar, buildTarGz([{ name: '../outside.txt', data: 'bad' }]));
  await assert.rejects(extractArchive(tar, path.join(root, 'tar-out')), /escapes the destination/);
  const zip = path.join(root, 'evil.zip');
  await fs.writeFile(zip, buildZip([{ name: '../../outside.txt', method: 0, data: 'bad' }]));
  await assert.rejects(extractArchive(zip, path.join(root, 'zip-out')), /escapes the destination/);
  await assert.rejects(fs.stat(path.join(root, 'outside.txt')));
});

test('flattenSingleRoot ignores archives with several top-level entries', async t => {
  const root = await workspace(t);
  await fs.mkdir(path.join(root, 'a'), { recursive: true });
  await fs.mkdir(path.join(root, 'b'), { recursive: true });
  await flattenSingleRoot(root);
  assert.deepEqual((await fs.readdir(root)).sort(), ['a', 'b']);
});

const fixture = name => path.join(__dirname, 'fixtures', name);

test('txz extraction decodes in-process, flattens the root and keeps permissions', async t => {
  const root = await workspace(t);
  const destination = path.join(root, 'installed');
  await extractArchive(fixture('toolchain.txz'), destination);
  const compiler = path.join(destination, 'bin', 'riscv32-elf-gcc');
  assert.equal(await fs.readFile(compiler, 'utf8'), '#!/bin/sh\necho andes gcc\n');
  assert.equal(await fs.readFile(path.join(destination, 'readme.txt'), 'utf8'), 'Andes toolchain fixture\n'.repeat(4));
  assert.equal((await fs.stat(path.join(destination, 'lib', 'data.bin'))).size, 200 * (96 + 30));
  if (process.platform !== 'win32') {
    assert.ok((await fs.stat(compiler)).mode & 0o111);
    assert.equal(await fs.readlink(path.join(destination, 'bin', 'riscv32-unknown-elf-gcc')), 'riscv32-elf-gcc');
  }
});

test('txz entries escaping the destination are rejected before extraction', async t => {
  const root = await workspace(t);
  await assert.rejects(extractArchive(fixture('escape.txz'), path.join(root, 'out')), /escapes the destination/);
  await assert.rejects(fs.access(path.join(root, 'outside.txt')));
});

test('a corrupt txz archive reports a clear error', async t => {
  const root = await workspace(t);
  const archive = path.join(root, 'broken.txz');
  await fs.writeFile(archive, 'not an archive');
  await assert.rejects(extractArchive(archive, path.join(root, 'broken')), /Not a valid xz archive/);
});

test('the built-in xz decoder streams the tar payload without external tools', async () => {
  const chunks = [];
  let progress = 0;
  for await (const chunk of decompressXz(fixture('toolchain.txz'), { onProgress: value => { progress = value.processed; } })) chunks.push(chunk);
  const tar = Buffer.concat(chunks);
  assert.equal(tar.length, 30720);
  assert.equal(tar.subarray(257, 262).toString(), 'ustar');
  assert.equal(progress, tar.length);
});
