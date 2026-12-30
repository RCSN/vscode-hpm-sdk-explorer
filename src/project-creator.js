'use strict';

const { t } = require('./i18n');

const fs = require('node:fs/promises');
const path = require('node:path');
const catalog = require('./catalog');
const project = require('./project');

const WINDOWS_RESERVED = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;
const IGNORED_EXISTING = new Set(['.vscode', '.git', '.gitignore', 'README.md', '.DS_Store', 'Thumbs.db']);

function validateProjectName(value) {
  const name = String(value || '');
  if (!name) return t("请输入工程名称。");
  if (name.length > 64) return t("工程名称不能超过 64 个字符。");
  if (/[\s\\/:*?"<>|]/.test(name)) return t("工程名称不能包含空格或特殊字符，只能包含字母、数字、下划线和连字符。");
  if (!/^[A-Za-z_][A-Za-z0-9_-]*$/.test(name)) return t("工程名称必须以字母或下划线开头，只能包含字母、数字、下划线和连字符。");
  if (WINDOWS_RESERVED.test(name)) return t("工程名称不能使用 Windows 保留名称：{0}", name);
  if (catalog.skipDirectory(name)) return t("工程名称不能使用 build、output 等扫描排除目录名称。");
  return '';
}

function validateBoardName(value) {
  const name = String(value || '');
  if (!name) return t("请输入板卡名称。");
  if (name.length > 64) return t("板卡名称不能超过 64 个字符。");
  if (/[\s\\/:*?"<>|]/.test(name)) return t("板卡名称不能包含空格或特殊字符，只能包含字母、数字、点、下划线和连字符。");
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) return t("板卡名称必须以字母或数字开头，只能包含字母、数字、点、下划线和连字符。");
  if (name.includes('..') || name.endsWith('.')) return t("板卡名称格式无效。");
  if (WINDOWS_RESERVED.test(name)) return t("板卡名称不能使用 Windows 保留名称：{0}", name);
  return '';
}

function mainSource() {
  return [
    '#include <stdio.h>',
    '#include "board.h"',
    '#include "hpm_debug_console.h"',
    '',
    'int main(void)',
    '{',
    '    board_init();',
    '    printf("hello world\\n");',
    '    while (1) {',
    '    }',
    '    return 0;',
    '}',
    ''
  ].join('\n');
}

function cmakeLists(name, customBoard) {
  const lines = [
    'cmake_minimum_required(VERSION 3.13)',
    '',
    `set(APP_NAME ${name})`
  ];
  if (customBoard) lines.push(
    'if(NOT BOARD_SEARCH_PATH)',
    '  set(BOARD_SEARCH_PATH "${CMAKE_CURRENT_SOURCE_DIR}/boards")',
    'endif()'
  );
  lines.push(
    '',
    'find_package(hpm-sdk REQUIRED HINTS $ENV{HPM_SDK_BASE})',
    `project(${name})`,
    '',
    'sdk_app_src(src/main.c)',
    'generate_ide_projects()',
    ''
  );
  return lines.join('\n');
}

async function collectBoardFiles({ sourceBoard, customName, sdkRoot }) {
  const sourceDir = sourceBoard?.directory;
  if (!sourceDir || !await project.isDirectory(sourceDir)) throw new Error(t("找不到源开发板目录：{0}", sourceDir || ''));
  const sourceName = sourceBoard.name;
  const boardOutput = `boards/${customName}`;
  const files = [];
  const skipped = new Set(['doc', 'README_en.rst', 'README_zh.rst', 'README.md', 'README.rst', 'tool_config.hpmpc']);
  async function walk(directory, relative) {
    const entries = await fs.readdir(directory, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name.startsWith('.') || skipped.has(entry.name) || entry.name.toLowerCase().endsWith('.png')) continue;
      const sourcePath = path.join(directory, entry.name);
      if (entry.isSymbolicLink()) throw new Error(t("源开发板目录包含不支持的符号链接：{0}", sourcePath));
      if (entry.isDirectory()) { await walk(sourcePath, relative ? `${relative}/${entry.name}` : entry.name); continue; }
      if (!entry.isFile()) continue;
      let targetName = entry.name;
      if (targetName === `${sourceName}.yaml`) targetName = `${customName}.yaml`;
      else if (targetName === `${sourceName}.cfg`) targetName = `${customName}.cfg`;
      let content = await fs.readFile(sourcePath);
      if (/\.(?:h|hpp)$/i.test(entry.name)) {
        const updated = content.toString('utf8').replace(/^(\s*#define\s+BOARD_NAME\s+)"[^"]*"/m, (_match, prefix) => `${prefix}"${customName}"`);
        content = Buffer.from(updated, 'utf8');
      }
      files.push({ relative: `${boardOutput}/${relative ? `${relative}/` : ''}${targetName}`, content });
    }
  }
  await walk(sourceDir, '');
  if (sdkRoot) {
    const openocdConfig = path.join(sdkRoot, 'boards', 'openocd', 'boards', `${sourceName}.cfg`);
    if (await project.isFile(openocdConfig) && !files.some(file => file.relative === `${boardOutput}/${customName}.cfg`)) {
      files.push({ relative: `${boardOutput}/${customName}.cfg`, content: await fs.readFile(openocdConfig) });
    }
  }
  return files;
}

async function writeProjectFiles(targetDirectory, files, { allowExisting = false } = {}) {
  const target = path.resolve(targetDirectory);
  const parent = path.dirname(target);
  const exists = await project.isDirectory(target);
  if (exists) {
    if (!allowExisting) throw new Error(t("目标目录已存在，请选择其他目录或工程名称。"));
    const entries = await fs.readdir(target, { withFileTypes: true });
    if (entries.some(entry => !IGNORED_EXISTING.has(entry.name))) throw new Error(t("目标目录不是空目录，请选择空目录或修改工程名称。"));
    const created = [];
    try {
      for (const file of files) {
        const filename = path.join(target, ...file.relative.split('/'));
        await fs.mkdir(path.dirname(filename), { recursive: true });
        await fs.writeFile(filename, file.content, { flag: 'wx' });
        created.push(filename);
      }
    } catch (error) {
      for (const filename of created.reverse()) await fs.rm(filename, { force: true }).catch(() => {});
      throw error;
    }
    return { directory: target, created };
  }
  await fs.mkdir(parent, { recursive: true });
  const staging = await fs.mkdtemp(path.join(parent, `.${path.basename(target)}.tmp-`));
  try {
    for (const file of files) {
      const filename = path.join(staging, ...file.relative.split('/'));
      await fs.mkdir(path.dirname(filename), { recursive: true });
      await fs.writeFile(filename, file.content, { flag: 'wx' });
    }
    await fs.rename(staging, target);
    return { directory: target, created: files.map(file => path.join(target, ...file.relative.split('/'))) };
  } catch (error) {
    await fs.rm(staging, { recursive: true, force: true });
    throw error;
  }
}

async function createProject(options = {}) {
  const target = path.resolve(String(options.targetDirectory || ''));
  if (!options.targetDirectory) throw new Error(t("请选择工程目录。"));
  const name = String(options.name || '').trim();
  const nameError = validateProjectName(name);
  if (nameError) throw new Error(nameError);
  const template = options.template || 'minimal';
  if (!['minimal', 'custom-board'].includes(template)) throw new Error(t("不支持的工程模板：{0}", template));
  let customBoardName = '';
  let boardFiles = [];
  if (template === 'custom-board') {
    const customBoard = options.customBoard || {};
    customBoardName = String(customBoard.name || '').trim();
    const boardError = validateBoardName(customBoardName);
    if (boardError) throw new Error(boardError);
    if (!customBoard.sourceBoard?.directory || !customBoard.sourceBoard?.name) throw new Error(t("请选择要复制的 SDK 开发板。"));
    boardFiles = await collectBoardFiles({ sourceBoard: customBoard.sourceBoard, customName: customBoardName, sdkRoot: options.sdkRoot || '' });
  }
  const files = [
    { relative: 'CMakeLists.txt', content: cmakeLists(name, template === 'custom-board') },
    { relative: 'app.yaml', content: '# Created by HPM SDK Explorer\n' },
    { relative: 'src/main.c', content: mainSource() },
    { relative: 'README.md', content: `# ${name}\n\nHPM SDK application created by HPM SDK Explorer.\n` },
    { relative: '.gitignore', content: 'build/\nCMakeLists.txt.localized.bak\nCMakeLists.txt.unlocalized.bak\n' },
    ...boardFiles
  ];
  const exists = await project.isDirectory(target);
  if (exists) {
    if (!options.allowExisting) throw new Error(t("目标目录已存在，请选择其他目录或工程名称。"));
    for (const optional of ['README.md', '.gitignore']) {
      if (await project.isFile(path.join(target, optional))) {
        const index = files.findIndex(file => file.relative === optional);
        if (index >= 0) files.splice(index, 1);
      }
    }
  }
  const settingsRelative = '.vscode/settings.json';
  const hasSettings = files.some(file => file.relative === settingsRelative) || (exists && await project.isFile(path.join(target, settingsRelative)));
  if (options.writeSettings && options.sdkRoot && !hasSettings) {
    files.push({ relative: settingsRelative, content: JSON.stringify({ 'hpmExplorer.sdkPath': project.slash(options.sdkRoot) }, null, 4) + '\n' });
  }
  const written = await writeProjectFiles(target, files, { allowExisting: !!options.allowExisting });
  return {
    directory: written.directory, name, template, customBoard: customBoardName,
    sdkRoot: options.sdkRoot || '', files: files.map(file => file.relative)
  };
}

module.exports = { validateProjectName, validateBoardName, createProject, cmakeLists, mainSource };
