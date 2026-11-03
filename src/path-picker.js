'use strict';

const { t } = require('./i18n');

const fs = require('node:fs/promises');
const path = require('node:path');
const { expandPath } = require('./configuration');

async function pickPath(vscode, { title, value = '', workspaceRoot = process.cwd(), directoriesOnly = false, filters, openLabel }) {
  const initial = expandPath(value.trim().replace(/^"(.*)"$/, '$1'), workspaceRoot);
  // Bare tool names such as "cmake" are PATH commands, not starting folders.
  let location = path.isAbsolute(initial) ? path.resolve(initial)
    : /[\\/]/.test(initial) || initial.startsWith('.') ? path.resolve(workspaceRoot, initial) : workspaceRoot;
  let stat = await fs.stat(location).catch(() => null);
  if (stat?.isFile() && directoriesOnly) {
    location = path.dirname(location);
    stat = await fs.stat(location).catch(() => null);
  }
  if (!stat?.isDirectory() && !stat?.isFile()) location = workspaceRoot;

  // Desktop VS Code delegates this to the operating system's file/folder dialog.
  // Windows requires separate modes for files and folders.
  const selected = await vscode.window.showOpenDialog({
    title,
    openLabel: openLabel || (directoriesOnly ? t("选择文件夹") : t("选择程序")),
    defaultUri: vscode.Uri.file(location),
    canSelectFiles: !directoriesOnly,
    canSelectFolders: directoriesOnly,
    canSelectMany: false,
    ...(!directoriesOnly && (filters || process.platform === 'win32') ? { filters: filters || { [t("可执行文件")]: ['exe'], [t("所有文件")]: ['*'] } } : {})
  });
  return selected?.[0]?.fsPath;
}

module.exports = { pickPath };
