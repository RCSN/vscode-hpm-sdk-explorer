'use strict';

// Generate a read-only, offline UI preview from the real SDK catalog. This does
// not load VS Code, write CMake settings, or execute any build commands.
const fs = require('node:fs/promises');
const path = require('node:path');
const { scanSamples, scanBoards, loadModes } = require('../src/catalog');
const { renderHtml } = require('../src/webview');
const { checkCompatibility } = require('../src/compatibility');

async function main() {
  const extensionRoot = path.resolve(__dirname, '..');
  const root = path.resolve(process.argv[2] || process.env.HPM_SDK_BASE || path.resolve(extensionRoot, '../..'));
  if (!(await fs.stat(path.join(root, 'cmake', 'application.cmake')).catch(() => null))?.isFile()) {
    throw new Error('请提供 HPM SDK 根目录：node scripts/preview.js <SDK目录>，或设置 HPM_SDK_BASE 环境变量。');
  }
  const output = path.join(extensionRoot, '.preview');
  const [{ samples }, { boards }, modes] = await Promise.all([scanSamples(root), scanBoards(root), loadModes(root)]);
  const sample = samples.find(item => item.relativePath === 'samples/hello_world') || samples[0];
  const board = boards.find(item => item.name === 'hpm5100evk') || boards[0];
  const compatibility = board ? await checkCompatibility(root, board, samples) : { results: {}, warning: '' };
  const annotated = samples.map(item => ({ ...item, compatibility: compatibility.results[item.id] }));
  const state = {
    workspace: { name: path.basename(root), path: root }, samples: annotated, boards, modes,
    compatibilitySummary: { unsupported: annotated.filter(item => item.compatibility?.status === 'unsupported').length },
    checkingCompatibility: false, compatibilityWarning: compatibility.warning,
    selection: { sampleId: sample?.id || '', board: boards.find(item => item.name === 'hpm5100evk')?.name || boards[0]?.name || '', memory: 'flash_xip', buildType: 'Debug' },
    favorites: samples.filter(item => ['samples/hello_world', 'samples/diy/rtl_sdr_host', 'samples/drivers/gpio'].includes(item.relativePath)).map(item => item.id),
    recent: [sample?.id].filter(Boolean), toolchain: 'GNURISCV_TOOLCHAIN_PATH',
    buildDirectory: path.join(root, 'build'),
    applied: false, busy: false, scanning: false, error: false,
    message: '离线界面预览。安装 VSIX 后，“应用选择”和构建按钮会连接 CMake Tools。'
  };
  await fs.mkdir(output, { recursive: true });
  for (const name of ['main.css', 'messages.js', 'i18n.js', 'main.js']) await fs.copyFile(path.join(extensionRoot, 'media', name), path.join(output, name));
  const shim = `'use strict';\nconst state = ${JSON.stringify(state)};\n` + `
  function publish() { window.dispatchEvent(new MessageEvent('message', { data: { type: 'state', state } })); }
  window.acquireVsCodeApi = () => ({
    getState: () => ({}), setState: () => {}, postMessage: message => {
      if (message.command === 'chooseSample') { state.selection.sampleId = message.id; state.recent = [message.id, ...state.recent.filter(id => id !== message.id)]; }
      if (message.command === 'chooseMemory') state.selection.memory = message.value;
      if (message.command === 'chooseBuildType') state.selection.buildType = message.value;
      if (message.command === 'toggleFavorite') state.favorites = state.favorites.includes(message.id) ? state.favorites.filter(id => id !== message.id) : [...state.favorites, message.id];
      if (message.command === 'selectBoard') state.message = '离线预览显示 HPM5100EVK 的筛选结果；安装插件后可切换开发板并重新筛选。';
      if (['apply', 'configure', 'build', 'restoreSettings'].includes(message.command)) state.message = '这是离线界面预览。请在 VS Code 安装 VSIX 后执行此操作。';
      setTimeout(publish, 0);
    }
  });
  `;
  await fs.writeFile(path.join(output, 'preview-host.js'), shim);
  const html = renderHtml({ cssUri: './main.css', scriptUri: './main.js', cspSource: 'file:', nonce: 'offline-preview' }).replace('<script nonce="offline-preview" src="./main.js">', '<script nonce="offline-preview" src="./preview-host.js"></script>\n  <script nonce="offline-preview" src="./main.js">');
  await fs.writeFile(path.join(output, 'index.html'), html);
  console.log(JSON.stringify({ preview: path.join(output, 'index.html'), samples: samples.length, boards: boards.length, modes: modes.length, unsupported: state.compatibilitySummary.unsupported }));
}

main().catch(error => { console.error(error); process.exitCode = 1; });
