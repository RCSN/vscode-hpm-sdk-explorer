'use strict';

const { t } = require('./i18n');

// VS Code extension dependencies that the explorer can install by itself from
// the configured extension gallery (Marketplace or an internal mirror).
const DEPENDENCIES = [
  { id: 'ms-vscode.cmake-tools', label: 'CMake Tools', required: true },
  { id: 'marus25.cortex-debug', label: 'Cortex-Debug', required: true }
];

function status(vscode) {
  return DEPENDENCIES.map(item => ({ ...item, installed: !!vscode.extensions?.getExtension(item.id) }));
}

function missing(vscode) {
  return status(vscode).filter(item => !item.installed);
}

function installCommand(vscode) {
  return vscode.commands?.executeCommand
    ? id => vscode.commands.executeCommand('workbench.extensions.installExtension', id)
    : null;
}

async function install(vscode, id, { attempts = 10, delay = 200 } = {}) {
  const run = installCommand(vscode);
  if (!run) throw new Error(t("当前 VS Code 不支持自动安装扩展，请手动安装 {0}。", id));
  await run(id);
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (vscode.extensions?.getExtension(id)) return true;
    await new Promise(resolve => setTimeout(resolve, delay));
  }
  throw new Error(t("扩展 {0} 安装后尚未载入，请重新加载窗口。", id));
}

module.exports = { DEPENDENCIES, status, missing, install };
