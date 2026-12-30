'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const project = require('../src/project');

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'hpm-explorer-project-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  async function write(name, content = '') {
    const filename = path.join(root, name);
    await fs.mkdir(path.dirname(filename), { recursive: true });
    await fs.writeFile(filename, content);
    return filename;
  }
  return { root, write };
}

test('parses HPM application settings, conditional defaults and BOARD_SEARCH_PATH variables', () => {
  const cmake = `
# set(BOARD ignored_in_comment)
#[[ find_package(hpm-sdk) should not count in a block comment ]]
cmake_minimum_required(VERSION 3.13)
set(APP_NAME "my_app")
if("\${HPM_BUILD_TYPE}" STREQUAL "")
  set(HPM_BUILD_TYPE flash_xip)
endif()
set(BOARD custom_board)
set(BOARD_SEARCH_PATH "\${CMAKE_CURRENT_SOURCE_DIR}/boards" "\${CMAKE_CURRENT_SOURCE_DIR}/extra boards")
find_package(hpm-sdk REQUIRED HINTS $ENV{HPM_SDK_BASE})
project(my_app)
`;
  const parsed = project.parseProjectCmake(cmake, '/work/app');
  assert.equal(parsed.appName, 'my_app');
  assert.equal(parsed.projectName, 'my_app');
  assert.equal(parsed.fixedBoard, 'custom_board');
  assert.equal(parsed.fixedMemory, '');
  assert.deepEqual(parsed.boardSearchPaths, ['boards', 'extra boards'].map(name => path.resolve('/work/app', name).replace(/\\/g, '/')));
  assert.equal(project.parseProjectCmake('# find_package(hpm-sdk)', '/work/app'), null);
});

test('unresolved BOARD_SEARCH_PATH variables are reported and ignored', () => {
  const parsed = project.parseProjectCmake(`
    set(BOARD_SEARCH_PATH "\${UNKNOWN_ROOT}/boards")
    find_package(hpm-sdk REQUIRED)
  `, '/work/app');
  assert.deepEqual(parsed.boardSearchPaths, []);
  assert.match(parsed.warnings.join('\n'), /BOARD_SEARCH_PATH/);
});

test('inspects external applications, auto-detects project boards and localization state', async t => {
  const { root, write } = await fixture(t);
  await write('cmake/application.cmake', '# sdk marker');
  await write('app/CMakeLists.txt', 'find_package(hpm-sdk REQUIRED HINTS $ENV{HPM_SDK_BASE})\nproject(app)\n');
  await fs.mkdir(path.join(root, 'app', 'boards', 'my_board'), { recursive: true });
  const info = await project.inspectProject(path.join(root, 'app'));
  assert.equal(info.localized, false);
  assert.equal(info.projectRoot, path.join(root, 'app').replace(/\\/g, '/'));
  assert.deepEqual(info.boardSearchPaths, [path.join(root, 'app', 'boards').replace(/\\/g, '/')]);
  await fs.mkdir(path.join(root, 'app', 'hpm_sdk_localized_for_hpm5100evk'), { recursive: true });
  assert.equal((await project.inspectProject(path.join(root, 'app'))).localized, false);
  await write('app/CMakeLists.txt.localized.bak', 'backup');
  const localized = await project.inspectProject(path.join(root, 'app'));
  assert.equal(localized.localized, true);
  assert.match(localized.localizedDirectory, /hpm_sdk_localized_for_hpm5100evk$/);
});

test('scans a root project or nested project directories while skipping SDK and build folders', async t => {
  const { root, write } = await fixture(t);
  await write('CMakeLists.txt', 'find_package(hpm-sdk REQUIRED)\nproject(root_app)\n');
  await write('README.md', '# root_app_title\n');
  let apps = await project.scanProjectApplications(root);
  assert.equal(apps.length, 1);
  assert.equal(apps[0].name, path.basename(root));
  assert.equal(apps[0].relativePath, path.basename(root));
  assert.equal(apps[0].title, 'root_app_title');
  assert.equal(apps[0].isProject, true);

  const container = path.join(root, 'container');
  await fs.mkdir(container);
  await write('container/firmware/CMakeLists.txt', 'find_package(hpm-sdk REQUIRED)\nproject(firmware)\n');
  await write('container/build/CMakeLists.txt', 'find_package(hpm-sdk REQUIRED)\nproject(ignored)\n');
  await write('container/hpm_sdk/cmake/application.cmake', '# sdk');
  await write('container/hpm_sdk/CMakeLists.txt', 'find_package(hpm-sdk REQUIRED)\nproject(sdk_sample)\n');
  apps = await project.scanProjectApplications(container);
  assert.deepEqual(apps.map(app => app.relativePath), ['firmware']);
  assert.equal(await project.findPrimaryProjectDirectory(container), path.join(container, 'firmware'));
});

test('runs localize and unlocalize SDK targets through an injectable runner', async () => {
  const calls = [];
  const runner = async (...args) => { calls.push(args); return { output: 'done' }; };
  await project.runLocalization({ cmakePath: '/bin/cmake', buildDirectory: '/work/app/build', projectRoot: '/work/app', environment: { PATH: '/bin' }, target: 'localize_sdk', runner });
  assert.deepEqual(calls[0][0], '/bin/cmake');
  assert.deepEqual(calls[0][1], ['--build', '/work/app/build', '--target', 'localize_sdk']);
  assert.equal(calls[0][2].cwd, '/work/app');
  assert.deepEqual(calls[0][2].env, { PATH: '/bin' });
  await assert.rejects(project.runLocalization({ cmakePath: 'cmake', buildDirectory: 'build', projectRoot: '/work/app', target: 'other', runner }), /不支持的本地化操作/);
});
