'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { extractArchive, flattenSingleRoot } = require('../src/archive');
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

const { execFileSync } = require('node:child_process');

function systemTarAvailable() {
  try { execFileSync('tar', ['--version'], { stdio: 'ignore' }); return true; }
  catch { return false; }
}

test('txz extraction delegates to system tar, flattens the root and keeps permissions', async t => {
  if (!systemTarAvailable()) { t.skip('system tar is not available'); return; }
  const root = await workspace(t);
  const source = path.join(root, 'source');
  await fs.mkdir(path.join(source, 'toolchain', 'bin'), { recursive: true });
  await fs.writeFile(path.join(source, 'toolchain', 'bin', 'riscv32-elf-gcc'), 'gcc fixture');
  await fs.writeFile(path.join(source, 'toolchain', 'readme.txt'), 'readme');
  if (process.platform !== 'win32') await fs.chmod(path.join(source, 'toolchain', 'bin', 'riscv32-elf-gcc'), 0o755);
  const archive = path.join(root, 'toolchain.txz');
  try { execFileSync('tar', ['-cJf', archive, '-C', source, 'toolchain']); }
  catch { t.skip('system tar cannot create xz archives'); return; }
  const destination = path.join(root, 'installed');
  await extractArchive(archive, destination);
  assert.equal(await fs.readFile(path.join(destination, 'bin', 'riscv32-elf-gcc'), 'utf8'), 'gcc fixture');
  assert.equal(await fs.readFile(path.join(destination, 'readme.txt'), 'utf8'), 'readme');
  if (process.platform !== 'win32') assert.ok((await fs.stat(path.join(destination, 'bin', 'riscv32-elf-gcc'))).mode & 0o111);
});

test('txz entries escaping the destination are rejected before extraction', async t => {
  if (!systemTarAvailable()) { t.skip('system tar is not available'); return; }
  const root = await workspace(t);
  const source = path.join(root, 'evil-source');
  await fs.mkdir(source, { recursive: true });
  await fs.writeFile(path.join(source, 'inside.txt'), 'payload');
  const archive = path.join(root, 'evil.txz');
  try { execFileSync('tar', ['-cJf', archive, '-C', source, '--transform=s|inside.txt|../outside.txt|', 'inside.txt']); }
  catch { t.skip('system tar cannot rewrite member names'); return; }
  await assert.rejects(extractArchive(archive, path.join(root, 'out')), /escapes the destination/);
  await assert.rejects(fs.access(path.join(root, 'outside.txt')));
});

test('a corrupt txz archive reports a clear error', async t => {
  if (!systemTarAvailable()) { t.skip('system tar is not available'); return; }
  const root = await workspace(t);
  const archive = path.join(root, 'broken.txz');
  await fs.writeFile(archive, 'not an archive');
  await assert.rejects(extractArchive(archive, path.join(root, 'broken')), /tar/);
});
