'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { isApplication, scanSamples, scanBoards, loadModes } = require('../src/catalog');

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'hpm-explorer-catalog-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return { root, async write(name, contents) { const filename = path.join(root, name); await fs.mkdir(path.dirname(filename), { recursive: true }); await fs.writeFile(filename, contents); } };
}

test('finds application entries without requiring metadata; ignores commented examples and generated copies', async t => {
  const { root, write } = await fixture(t);
  await write('samples/spi/master/CMakeLists.txt', 'find_package(\n  hpm-sdk REQUIRED\n)');
  await write('samples/spi/master/README_zh.rst', '.. comment\n\nSPI 主机\n========\n');
  await write('samples/i2c/master/CMakeLists.txt', 'find_package(hpm-sdk REQUIRED)');
  await write('samples/spi/master/build/CMakeLists.txt', 'find_package(hpm-sdk REQUIRED)');
  await write('samples/spi/master/debug_build/CMakeLists.txt', 'find_package(hpm-sdk REQUIRED)');
  await write('samples/library/CMakeLists.txt', '# find_package(hpm-sdk REQUIRED)\nadd_library(lib x.c)');
  await write('samples/parent/CMakeLists.txt', 'add_subdirectory(child)');
  await write('samples/parent/child/CMakeLists.txt', 'find_package(hpm-sdk REQUIRED)');
  const { samples, warnings } = await scanSamples(root, ['samples', 'samples/spi', 'missing']);
  assert.equal(samples.length, 3);
  assert.equal(warnings.length, 0);
  assert.equal(samples.find(sample => sample.relativePath === 'samples/spi/master').title, 'SPI 主机');
  assert.equal(samples.find(sample => sample.relativePath === 'samples/spi/master').metadata, null);
  assert.equal(new Set(samples.map(sample => sample.id)).size, 3);
});

test('does not interpret CMake comments as applications', () => {
  assert.equal(isApplication('#[[\nfind_package(hpm-sdk REQUIRED)\n]]\nproject(x)'), false);
  assert.equal(isApplication('#[=[\nfind_package(hpm-sdk REQUIRED)\n]=]\nproject(x)'), false);
  assert.equal(isApplication('find_package("hpm-sdk" REQUIRED)'), true);
  assert.equal(isApplication('find_package(hpm-sdk-other REQUIRED)'), false);
});

test('custom boards override SDK boards and carry the root needed by BOARD_SEARCH_PATH', async t => {
  const { root, write } = await fixture(t);
  await write('boards/evk/evk.yaml', 'board:\n  soc: HPM5151 # comment\n');
  await write('boards/not-a-board/other.yaml', 'board:\n  soc: HPM0000');
  await write('custom/evk/evk.yaml', 'board:\n  soc: HPM6880\n');
  await write('custom/new/new.yaml', 'board:\n  soc: HPM5301\n');
  const { boards } = await scanBoards(root, ['custom']);
  assert.equal(boards.length, 2);
  assert.equal(boards.find(board => board.name === 'evk').soc, 'HPM6880');
  assert.equal(boards.find(board => board.name === 'evk').searchPath, path.join(root, 'custom'));
});

test('loads supported modes from SDK rather than relying on a fixed UI list', async t => {
  const { root, write } = await fixture(t);
  await write('cmake/application.cmake', '# set(supported_hpm_build_types "incorrect")\nset(supported_hpm_build_types "ram|flash_xip|future_mode")');
  assert.deepEqual((await loadModes(root)).map(mode => mode.name), ['ram', 'flash_xip', 'future_mode']);
});
