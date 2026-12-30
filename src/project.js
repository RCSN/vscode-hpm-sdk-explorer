'use strict';

const { t } = require('./i18n');

const fs = require('node:fs/promises');
const path = require('node:path');
const { execFile } = require('node:child_process');
const catalog = require('./catalog');

const LOCALIZED_BACKUP = 'CMakeLists.txt.localized.bak';
const LOCALIZED_PREFIX = 'hpm_sdk_localized';

function slash(value) { return String(value).replace(/\\/g, '/'); }
async function isFile(filename) { return !!(await fs.stat(filename).catch(() => null))?.isFile(); }
async function isDirectory(filename) { return !!(await fs.stat(filename).catch(() => null))?.isDirectory(); }
async function isSdkRoot(directory) { return !!directory && await isFile(path.join(directory, 'cmake', 'application.cmake')); }

function stripCmakeComments(text) {
  const withoutBlocks = text.replace(/#\[(=*)\[[\s\S]*?\]\1\]/g, match => match.replace(/[^\r\n]/g, ' '));
  return withoutBlocks.split(/\r?\n/).map(line => {
    let quoted = false;
    for (let index = 0; index < line.length; index++) {
      const character = line[index];
      if (character === '"' && line[index - 1] !== '\\') quoted = !quoted;
      else if (character === '#' && !quoted) return line.slice(0, index);
    }
    return line;
  }).join('\n');
}

function conditionalDepths(lines) {
  const depths = [];
  let depth = 0;
  for (const line of lines) {
    const trimmed = line.trim();
    if (/^(?:endif|endforeach|endwhile|endfunction|endmacro)\s*\(/i.test(trimmed)) {
      depth = Math.max(0, depth - 1);
      depths.push(depth);
      continue;
    }
    depths.push(depth);
    if (/^(?:if|foreach|while|function|macro)\s*\(/i.test(trimmed)) depth += 1;
  }
  return depths;
}

function tokenizeSetArgs(value) {
  const tokens = [];
  let token = '';
  let quoted = false;
  let hasToken = false;
  for (let index = 0; index < value.length; index++) {
    const character = value[index];
    if (quoted) {
      if (character === '\\' && index + 1 < value.length) token += value[++index];
      else if (character === '"') quoted = false;
      else token += character;
      hasToken = true;
    } else if (character === '"') {
      quoted = true; hasToken = true;
    } else if (/\s/.test(character)) {
      if (hasToken) { tokens.push(token); token = ''; hasToken = false; }
    } else {
      token += character; hasToken = true;
    }
  }
  if (hasToken) tokens.push(token);
  return tokens;
}

function findSetCommands(text, depths) {
  const commands = [];
  const lineStarts = [0];
  for (let index = 0; index < text.length; index++) if (text[index] === '\n') lineStarts.push(index + 1);
  const lineAt = position => {
    let low = 0, high = lineStarts.length - 1;
    while (low <= high) {
      const middle = (low + high) >> 1;
      if (lineStarts[middle] <= position) low = middle + 1; else high = middle - 1;
    }
    return Math.max(0, high);
  };
  const pattern = /\bset\s*\(/gi;
  let match;
  while ((match = pattern.exec(text))) {
    const open = match.index + match[0].length;
    let depth = 1;
    let quoted = false;
    let index = open;
    for (; index < text.length; index++) {
      const character = text[index];
      if (quoted) {
        if (character === '\\') index++;
        else if (character === '"') quoted = false;
      } else if (character === '"') quoted = true;
      else if (character === '(') depth++;
      else if (character === ')' && --depth === 0) break;
    }
    if (depth !== 0) break;
    const tokens = tokenizeSetArgs(text.slice(open, index));
    const line = lineAt(match.index);
    if (tokens.length) commands.push({
      name: tokens[0], args: tokens.slice(1), line,
      conditional: (depths[line] || 0) > 0
    });
  }
  return commands;
}

function expandCmakePath(value, projectRoot) {
  const root = slash(path.resolve(projectRoot));
  let expanded = String(value || '').trim();
  if (!expanded) return '';
  expanded = expanded.replace(/\$\{(?:CMAKE_CURRENT_SOURCE_DIR|CMAKE_SOURCE_DIR|PROJECT_SOURCE_DIR|CMAKE_CURRENT_LIST_DIR)\}/g, root);
  expanded = expanded.replace(/^\$\{workspaceFolder\}/g, root);
  if (/\$\{|\$ENV\{/i.test(expanded)) return '';
  return slash(path.isAbsolute(expanded) ? path.resolve(expanded) : path.resolve(projectRoot, expanded));
}

function parseProjectCmake(text, projectRoot) {
  const cleaned = stripCmakeComments(text);
  if (!catalog.isApplication(cleaned)) return null;
  const lines = cleaned.split('\n');
  const depths = conditionalDepths(lines);
  const result = {
    isApplication: true, appName: '', projectName: '', boardSearchPaths: [],
    fixedBoard: '', fixedMemory: '', localized: /\bLOCALIZED_BOARD\b/.test(cleaned), warnings: []
  };
  const project = cleaned.match(/\bproject\s*\(\s*["']?([A-Za-z0-9_.-]+)/i);
  if (project) result.projectName = project[1];
  let unresolvedSearchPath = false;
  for (const command of findSetCommands(cleaned, depths)) {
    const key = command.name.toUpperCase();
    const first = command.args[0] || '';
    if (key === 'APP_NAME') {
      if (first && !/\$\{|\$ENV\{/i.test(first)) result.appName = first;
    } else if (key === 'BOARD') {
      if (first && !/\$\{|\$ENV\{/i.test(first) && !command.conditional) result.fixedBoard = first;
    } else if (key === 'HPM_BUILD_TYPE') {
      if (first && !/\$\{|\$ENV\{/i.test(first) && !command.conditional) result.fixedMemory = first;
    } else if (key === 'BOARD_SEARCH_PATH') {
      for (const token of command.args) {
        const resolved = expandCmakePath(token, projectRoot);
        if (!resolved) { if (token) unresolvedSearchPath = true; continue; }
        if (!result.boardSearchPaths.includes(resolved)) result.boardSearchPaths.push(resolved);
      }
    }
  }
  if (unresolvedSearchPath) result.warnings.push("工程 CMakeLists.txt 中的 BOARD_SEARCH_PATH 包含无法解析的变量，已忽略相关路径。");
  return result;
}

async function inspectProject(projectRoot) {
  const root = path.resolve(projectRoot);
  const text = await catalog.readText(path.join(root, 'CMakeLists.txt'));
  const parsed = parseProjectCmake(text, root);
  if (!parsed) return null;
  const projectBoards = slash(path.join(root, 'boards'));
  if (await isDirectory(projectBoards) && !parsed.boardSearchPaths.includes(projectBoards)) parsed.boardSearchPaths.push(projectBoards);
  parsed.boardSearchPaths = (await Promise.all(parsed.boardSearchPaths.map(async directory => await isDirectory(directory) ? slash(path.resolve(directory)) : null))).filter(Boolean);
  const backup = await isFile(path.join(root, LOCALIZED_BACKUP));
  const entries = await fs.readdir(root, { withFileTypes: true }).catch(() => []);
  const localizedDirectories = entries.filter(entry => entry.isDirectory() && entry.name.startsWith(LOCALIZED_PREFIX)).map(entry => slash(path.join(root, entry.name)));
  parsed.localized = parsed.localized || backup;
  parsed.localizedDirectory = localizedDirectories[0] || '';
  parsed.projectRoot = slash(root);
  return parsed;
}

async function describeProjectApplication(workspaceRoot, directory, entries) {
  const root = path.resolve(workspaceRoot);
  const resolved = path.resolve(directory);
  const names = entries ? entries.map(entry => entry.name) : await fs.readdir(resolved);
  const readme = ['README_zh.rst', 'README_zh.md', 'README.md', 'README_en.rst', 'README.rst'].find(name => names.includes(name));
  const relative = slash(path.relative(root, resolved));
  return {
    id: slash(resolved), directory: resolved,
    relativePath: relative || path.basename(root),
    name: path.basename(resolved), category: 'project',
    title: catalog.readmeTitle(readme ? await catalog.readText(path.join(resolved, readme)) : '', path.basename(resolved)),
    readme: readme ? path.join(resolved, readme) : null,
    metadata: names.includes('app.yaml') ? path.join(resolved, 'app.yaml') : null,
    isProject: true, projectRoot: root
  };
}

async function scanProjectApplications(workspaceRoot) {
  const root = path.resolve(workspaceRoot);
  const isRootApplication = async directory => (await isFile(path.join(directory, 'CMakeLists.txt'))) && catalog.isApplication(await catalog.readText(path.join(directory, 'CMakeLists.txt')));
  if (await isRootApplication(root)) return [await describeProjectApplication(root, root)];
  const found = [];
  const visited = new Set();
  async function walk(directory, depth) {
    const key = process.platform === 'win32' ? directory.toLowerCase() : directory;
    if (visited.has(key)) return;
    visited.add(key);
    let entries;
    try { entries = await fs.readdir(directory, { withFileTypes: true }); } catch { return; }
    if (entries.some(entry => entry.name === 'CMakeLists.txt' && entry.isFile()) && await isRootApplication(directory)) {
      try { found.push(await describeProjectApplication(root, directory, entries)); } catch { /* Keep scanning other applications. */ }
    }
    if (depth >= 3) return;
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith('.') || catalog.skipDirectory(entry.name)) continue;
      const child = path.join(directory, entry.name);
      if (await isSdkRoot(child)) continue;
      await walk(child, depth + 1);
    }
  }
  await walk(root, 0);
  found.sort((a, b) => a.relativePath.localeCompare(b.relativePath, 'en'));
  return found;
}

async function findPrimaryProjectDirectory(workspaceRoot) {
  const applications = await scanProjectApplications(workspaceRoot);
  return applications[0]?.directory || '';
}

async function localizationStatus(projectRoot) {
  const info = await inspectProject(projectRoot);
  return { localized: !!info?.localized, localizedDirectory: info?.localizedDirectory || '' };
}

function runCommand(executable, args, options = {}) {
  return new Promise((resolve, reject) => {
    execFile(executable, args, options, (error, stdout, stderr) => {
      const output = [stdout, stderr].filter(Boolean).join('\n');
      if (error) {
        const failure = new Error(output.trim() || error.message);
        failure.code = error.code;
        failure.stdout = stdout;
        failure.stderr = stderr;
        reject(failure);
      } else resolve({ stdout: stdout || '', stderr: stderr || '', output });
    });
  });
}

async function runLocalization({ cmakePath, buildDirectory, projectRoot, environment, target, runner = runCommand }) {
  if (!['localize_sdk', 'unlocalize_sdk'].includes(target)) throw new Error(t("不支持的本地化操作：{0}", target));
  return runner(cmakePath, ['--build', buildDirectory, '--target', target], {
    cwd: projectRoot, env: environment, windowsHide: true,
    timeout: 10 * 60 * 1000, maxBuffer: 32 * 1024 * 1024
  });
}

module.exports = {
  slash, isFile, isDirectory, isSdkRoot, stripCmakeComments, tokenizeSetArgs,
  parseProjectCmake, inspectProject, scanProjectApplications,
  findPrimaryProjectDirectory, localizationStatus, runCommand, runLocalization
};
