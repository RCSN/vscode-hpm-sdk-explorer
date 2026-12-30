'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const catalog = require('../src/catalog');
const project = require('../src/project');
const creator = require('../src/project-creator');

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'hpm-explorer-creator-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  async function write(name, content = '') {
    const filename = path.join(root, name);
    await fs.mkdir(path.dirname(filename), { recursive: true });
    await fs.writeFile(filename, content);
    return filename;
  }
  return { root, write };
}

test('validates project and board names including Windows reserved and scan-excluded names', () => {
  assert.equal(creator.validateProjectName('my_app'), '');
  assert.equal(creator.validateProjectName('a-b_2'), '');
  assert.match(creator.validateProjectName(''), /请输入工程名称/);
  assert.match(creator.validateProjectName('1bad'), /开头/);
  assert.match(creator.validateProjectName('../escape'), /不能包含/);
  assert.match(creator.validateProjectName('get board'), /不能包含/);
  assert.match(creator.validateProjectName('CON'), /Windows 保留/);
  assert.match(creator.validateProjectName('build'), /build/);
  assert.match(creator.validateProjectName('my_build'), /build/);
  assert.match(creator.validateProjectName('output'), /build/);
  assert.equal(creator.validateBoardName('my_board-custom'), '');
  assert.equal(creator.validateBoardName('hpm5100evk.custom'), '');
  assert.match(creator.validateBoardName('..'), /板卡名称/);
  assert.match(creator.validateBoardName('bad/name'), /不能包含/);
});

test('creates a minimal HPM project with APP_NAME before find_package and SDK settings', async t => {
  const { root, write } = await fixture(t);
  await write('cmake/application.cmake', '# sdk marker');
  const target = path.join(root, 'my_app');
  const result = await creator.createProject({ targetDirectory: target, name: 'my_app', sdkRoot: root, writeSettings: true });
  assert.equal(result.directory, target);
  assert.equal(result.customBoard, '');
  const cmake = await fs.readFile(path.join(target, 'CMakeLists.txt'), 'utf8');
  assert.ok(cmake.indexOf('set(APP_NAME my_app)') >= 0);
  assert.ok(cmake.indexOf('set(APP_NAME my_app)') < cmake.indexOf('find_package(hpm-sdk REQUIRED HINTS $ENV{HPM_SDK_BASE})'));
  assert.match(cmake, /project\(my_app\)/);
  assert.match(cmake, /sdk_app_src\(src\/main\.c\)/);
  assert.match(cmake, /generate_ide_projects\(\)/);
  assert.match(await fs.readFile(path.join(target, 'src', 'main.c'), 'utf8'), /board_init\(\)/);
  assert.match(await fs.readFile(path.join(target, 'README.md'), 'utf8'), /^# my_app/);
  assert.match(await fs.readFile(path.join(target, '.gitignore'), 'utf8'), /build\//);
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(target, '.vscode', 'settings.json'), 'utf8')), { 'hpmExplorer.sdkPath': root.replace(/\\/g, '/') });
  const info = await project.inspectProject(target);
  assert.equal(info.appName, 'my_app');
  assert.equal(info.projectName, 'my_app');
  const apps = await project.scanProjectApplications(root);
  assert.ok(apps.some(app => app.directory === target));
  assert.equal(catalog.isApplication(cmake), true);
});

test('allows filling an effectively empty workspace without overwriting optional files', async t => {
  const { root, write } = await fixture(t);
  const target = path.join(root, 'workspace');
  await write('workspace/.vscode/settings.json', '{"keep":true}\n');
  await write('workspace/README.md', '# Existing readme\n');
  await write('workspace/.gitignore', 'custom\n');
  const result = await creator.createProject({ targetDirectory: target, name: 'workspace_app', allowExisting: true });
  assert.equal(result.name, 'workspace_app');
  assert.equal(await fs.readFile(path.join(target, 'README.md'), 'utf8'), '# Existing readme\n');
  assert.equal(await fs.readFile(path.join(target, '.gitignore'), 'utf8'), 'custom\n');
  assert.equal(await fs.readFile(path.join(target, '.vscode', 'settings.json'), 'utf8'), '{"keep":true}\n');
  assert.match(await fs.readFile(path.join(target, 'CMakeLists.txt'), 'utf8'), /set\(APP_NAME workspace_app\)/);
  assert.match(await fs.readFile(path.join(target, 'src', 'main.c'), 'utf8'), /printf\("hello world/);
});

test('rejects existing non-empty targets and conflicting project files without modifying them', async t => {
  const { root, write } = await fixture(t);
  const nonEmpty = path.join(root, 'nonempty');
  await write('nonempty/notes.txt', 'keep');
  await assert.rejects(creator.createProject({ targetDirectory: nonEmpty, name: 'app', allowExisting: true }), /不是空目录/);
  assert.equal(await fs.readFile(path.join(nonEmpty, 'notes.txt'), 'utf8'), 'keep');
  await assert.rejects(fs.stat(path.join(nonEmpty, 'CMakeLists.txt')), { code: 'ENOENT' });

  const existing = path.join(root, 'existing');
  await write('existing/CMakeLists.txt', 'original');
  await assert.rejects(creator.createProject({ targetDirectory: existing, name: 'app' }), /目标目录已存在/);
  assert.equal(await fs.readFile(path.join(existing, 'CMakeLists.txt'), 'utf8'), 'original');
});

test('creates a custom board project from an SDK board with renamed YAML, OpenOCD config and BOARD_SEARCH_PATH', async t => {
  const { root, write } = await fixture(t);
  const sourceBoardDirectory = path.join(root, 'boards', 'hpm5100evk');
  await write('boards/hpm5100evk/CMakeLists.txt', 'sdk_inc(.)\nsdk_src(board.c)\n');
  await write('boards/hpm5100evk/board.h', '#define BOARD_NAME          "hpm5100evk"\n');
  await write('boards/hpm5100evk/board.c', 'void board_init(void) {}\n');
  await write('boards/hpm5100evk/hpm5100evk.yaml', 'board:\n  soc: HPM5151\n');
  await write('boards/hpm5100evk/README_zh.rst', 'docs\n');
  await write('boards/hpm5100evk/doc/picture.png', 'image');
  await write('boards/openocd/boards/hpm5100evk.cfg', '# openocd board config\n');
  const target = path.join(root, 'workspace');
  const result = await creator.createProject({
    targetDirectory: target, name: 'board_app', allowExisting: true, template: 'custom-board',
    sdkRoot: root, customBoard: { name: 'my_board', sourceBoard: { name: 'hpm5100evk', directory: sourceBoardDirectory } }
  });
  assert.equal(result.customBoard, 'my_board');
  const boardRoot = path.join(target, 'boards', 'my_board');
  assert.equal(await fs.readFile(path.join(boardRoot, 'board.h'), 'utf8'), '#define BOARD_NAME          "my_board"\n');
  assert.match(await fs.readFile(path.join(boardRoot, 'my_board.yaml'), 'utf8'), /soc: HPM5151/);
  assert.equal(await fs.readFile(path.join(boardRoot, 'my_board.cfg'), 'utf8'), '# openocd board config\n');
  await assert.rejects(fs.stat(path.join(boardRoot, 'hpm5100evk.yaml')), { code: 'ENOENT' });
  await assert.rejects(fs.stat(path.join(boardRoot, 'README_zh.rst')), { code: 'ENOENT' });
  const cmake = await fs.readFile(path.join(target, 'CMakeLists.txt'), 'utf8');
  assert.match(cmake, /set\(BOARD_SEARCH_PATH "\$\{CMAKE_CURRENT_SOURCE_DIR\}\/boards"\)/);
  assert.ok(cmake.indexOf('set(BOARD_SEARCH_PATH') < cmake.indexOf('find_package(hpm-sdk'));
  const info = await project.inspectProject(target);
  assert.deepEqual(info.boardSearchPaths, [path.join(target, 'boards').replace(/\\/g, '/')]);
  const { boards } = await catalog.scanBoards(root, [path.join(target, 'boards')]);
  assert.ok(boards.some(board => board.name === 'my_board'));
});

test('fails cleanly when the custom board source is missing', async t => {
  const { root } = await fixture(t);
  const target = path.join(root, 'workspace');
  await fs.mkdir(target);
  await assert.rejects(creator.createProject({
    targetDirectory: target, name: 'board_app', allowExisting: true, template: 'custom-board',
    customBoard: { name: 'my_board', sourceBoard: { name: 'missing', directory: path.join(root, 'missing') } }
  }), /找不到源开发板目录/);
  await assert.rejects(fs.stat(path.join(target, 'CMakeLists.txt')), { code: 'ENOENT' });
});
