'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { assessBuild, validateBuildDirectory, writeBuildState, verifyConfiguredBuild } = require('../src/build-state');

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'hpm-explorer-buildstate-'));
  t.after(async () => {
    if (path.dirname(root) !== os.tmpdir() || !path.basename(root).startsWith('hpm-explorer-buildstate-')) throw new Error('Unexpected cleanup target');
    await fs.rm(root, { recursive: true, force: true });
  });
  const plan = {
    buildDirectory: path.join(root, 'build'), sourceDirectory: path.join(root, 'samples', 'demo'), buildSignature: 'config-a',
    configureSettings: { BOARD: 'evk', HPM_BUILD_TYPE: 'flash_xip', CMAKE_BUILD_TYPE: 'Debug' }
  };
  async function write(name, value) { const filename = path.join(root, name); await fs.mkdir(path.dirname(filename), { recursive: true }); await fs.writeFile(filename, value); }
  async function validCache() {
    await write('build/CMakeCache.txt', `CMAKE_HOME_DIRECTORY:INTERNAL=${plan.sourceDirectory}\nBOARD:STRING=evk\nHPM_BUILD_TYPE:STRING=flash_xip\nCMAKE_BUILD_TYPE:STRING=debug\n`);
    await writeBuildState(root, plan);
  }
  return { root, plan, write, validCache };
}

test('new build needs no cleanup, unmarked old output requires cleanup', async t => {
  const { root, plan, write } = await fixture(t);
  assert.equal((await assessBuild(root, plan)).needsClean, false);
  await write('build/hpm-explorer/legacy.bin', 'old');
  assert.equal((await assessBuild(root, plan)).needsClean, true);
});

test('same configuration preserves cache; changed signature forces cleanup', async t => {
  const { root, plan, validCache } = await fixture(t);
  await validCache();
  assert.equal((await assessBuild(root, plan)).needsClean, false);
  assert.equal((await assessBuild(root, { ...plan, buildSignature: 'config-b' })).needsClean, true);
});

test('configuration verification rejects a cache left on the previous source', async t => {
  const { root, plan, validCache, write } = await fixture(t);
  await validCache();
  await verifyConfiguredBuild(root, plan);
  await write('build/CMakeCache.txt', `CMAKE_HOME_DIRECTORY:INTERNAL=${path.join(root, 'samples', 'cherryrb')}\nBOARD:STRING=evk\nHPM_BUILD_TYPE:STRING=flash_xip\nCMAKE_BUILD_TYPE:STRING=debug\n`);
  await assert.rejects(verifyConfiguredBuild(root, plan), /实际源目录尚未切换成功/);
});

test('cache modified outside the plugin is checked even if its marker matches', async t => {
  const { root, plan, validCache, write } = await fixture(t);
  await validCache();
  await write('build/CMakeCache.txt', `CMAKE_HOME_DIRECTORY:INTERNAL=${plan.sourceDirectory}\nBOARD:STRING=another-evk\nHPM_BUILD_TYPE:STRING=flash_xip\nCMAKE_BUILD_TYPE:STRING=debug\n`);
  assert.equal((await assessBuild(root, plan)).needsClean, true);
});

test('cleanup target must be exactly SDK/build and cannot contain the current source', async t => {
  const { root, plan } = await fixture(t);
  await assert.rejects(validateBuildDirectory(root, { ...plan, buildDirectory: root }), /必须是当前 SDK/);
  await assert.rejects(validateBuildDirectory(root, { ...plan, buildDirectory: path.join(root, '..', 'other', 'build') }), /必须是当前 SDK/);
  await assert.rejects(validateBuildDirectory(root, { ...plan, sourceDirectory: path.join(root, 'build', 'source') }), /示例源码/);
});

test('cleanup refuses build directory junctions and symbolic links', async t => {
  const { root, plan } = await fixture(t);
  const outside = path.join(root, 'other-directory');
  await fs.mkdir(outside);
  await fs.symlink(outside, plan.buildDirectory, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(validateBuildDirectory(root, plan), /普通目录/);
});

test('project mode builds and validates inside projectRoot/build', async t => {
  const { root, write } = await fixture(t);
  const projectRoot = path.join(root, 'my_app');
  const plan = {
    buildRoot: projectRoot, buildDirectory: path.join(projectRoot, 'build'), sourceDirectory: projectRoot,
    buildSignature: 'project-config', configureSettings: { BOARD: 'evk', HPM_BUILD_TYPE: 'flash_xip', CMAKE_BUILD_TYPE: 'Debug' }
  };
  await write('my_app/CMakeLists.txt', 'find_package(hpm-sdk REQUIRED)');
  await write('my_app/build/CMakeCache.txt', `CMAKE_HOME_DIRECTORY:INTERNAL=${projectRoot}\nBOARD:STRING=evk\nHPM_BUILD_TYPE:STRING=flash_xip\nCMAKE_BUILD_TYPE:STRING=debug\n`);
  await writeBuildState(root, plan);
  await verifyConfiguredBuild(root, plan);
  assert.equal((await assessBuild(root, plan)).needsClean, false);
  await assert.rejects(validateBuildDirectory(root, { ...plan, buildDirectory: path.join(root, 'build') }), /构建目录必须/);
  await assert.rejects(validateBuildDirectory(root, { ...plan, sourceDirectory: path.join(projectRoot, 'build', 'src') }), /不能清理/);
});
