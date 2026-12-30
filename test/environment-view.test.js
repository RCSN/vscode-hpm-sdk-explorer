'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { EnvironmentView } = require('../src/environment-view');
const toolDownloads = require('../src/tool-downloads');

function viewFixture({ answers = [], installed = [], commands = [] } = {}) {
  const posted = [];
  const prompts = [];
  const executed = [];
  const opened = [];
  const explorer = {
    targetTriplet: () => 'riscv32-unknown-elf',
    output: { appendLine() {} },
    async execute(command, payload) { executed.push({ command, payload }); return { valid: true, values: payload?.values || {}, errors: {} }; },
    async getEnvironmentDraft() { return { values: {} }; }
  };
  const vscode = {
    extensions: { getExtension: id => (installed.includes(id) ? { id } : undefined) },
    commands: { async executeCommand(command, argument) { commands.push({ command, argument }); } },
    env: { async openExternal(uri) { opened.push(uri); return true; } },
    Uri: { parse: value => ({ toString: () => value, value }) },
    window: {
      async showInputBox(options) { prompts.push(options); return answers.length ? answers.shift() : options.value; },
      showOpenDialog: async () => undefined
    }
  };
  const view = new EnvironmentView(explorer, { workspaceState: { update: async () => {} } }, vscode);
  view.panel = { webview: { postMessage: message => posted.push(message) } };
  return { view, posted, prompts, executed, commands, opened, vscode, explorer };
}

test('per-tool download asks for a destination with a default path and reports completion', async t => {
  const original = toolDownloads.installComponent;
  const calls = [];
  toolDownloads.installComponent = async (field, destination, options) => {
    calls.push({ field, destination, triplet: options.triplet });
    options.onProgress?.({ phase: 'download', received: 50, total: 100 });
    return { value: `${destination}/bin/ninja`, variant: '' };
  };
  try {
    const f = viewFixture();
    await f.view.receive({ command: 'download', field: 'NINJA' });
    assert.equal(f.prompts.length, 1);
    assert.equal(f.prompts[0].title, '下载 Ninja');
    assert.equal(f.prompts[0].value, toolDownloads.defaultDestination('NINJA'));
    assert.equal(calls.length, 1);
    assert.equal(calls[0].destination, toolDownloads.defaultDestination('NINJA'));
    assert.equal(calls[0].triplet, 'riscv32-unknown-elf');
    assert.ok(f.posted.some(message => message.type === 'downloadProgress' && message.field === 'NINJA' && message.total === 100));
    const done = f.posted.find(message => message.type === 'downloadDone');
    assert.equal(done.field, 'NINJA');
    assert.equal(done.value, `${toolDownloads.defaultDestination('NINJA')}/bin/ninja`);
  } finally { toolDownloads.installComponent = original; }
});

test('cancelling the destination prompt does not download anything', async t => {
  const original = toolDownloads.installComponent;
  let called = false;
  toolDownloads.installComponent = async () => { called = true; return { value: '' }; };
  try {
    const f = viewFixture({ answers: [undefined] });
    f.vscode.window.showInputBox = async () => undefined;
    await f.view.receive({ command: 'download', field: 'CMAKE' });
    assert.equal(called, false);
    assert.ok(f.posted.some(message => message.type === 'notice' && /已取消下载/.test(message.message)));
  } finally { toolDownloads.installComponent = original; }
});

test('downloading tools missing from a batch asks for one root directory and creates per-tool subfolders', async t => {
  const original = toolDownloads.installComponent;
  const calls = [];
  toolDownloads.installComponent = async (field, destination) => {
    calls.push({ field, destination });
    return { value: destination, variant: field === 'GNURISCV_TOOLCHAIN_PATH' ? 'gcc' : '' };
  };
  try {
    const root = path.join(path.parse(process.cwd()).root, 'custom-tools-root');
    const f = viewFixture({ answers: [root] });
    await f.view.receive({ command: 'downloadMissing', fields: ['NINJA', 'CMAKE', 'GNURISCV_TOOLCHAIN_PATH'] });
    assert.equal(f.prompts.length, 1);
    assert.equal(f.prompts[0].value, toolDownloads.defaultInstallRoot());
    assert.deepEqual(calls, [
      { field: 'NINJA', destination: path.join(root, 'ninja') },
      { field: 'CMAKE', destination: path.join(root, 'cmake') },
      { field: 'GNURISCV_TOOLCHAIN_PATH', destination: path.join(root, 'riscv-gnu-toolchain') }
    ]);
    assert.equal(f.posted.filter(message => message.type === 'downloadDone').length, 3);
  } finally { toolDownloads.installComponent = original; }
});

test('download failures and unsupported fields are reported per field without stopping the view', async t => {
  const original = toolDownloads.installComponent;
  toolDownloads.installComponent = async () => { throw new Error('network down'); };
  try {
    const f = viewFixture();
    await f.view.receive({ command: 'download', field: 'NINJA' });
    assert.ok(f.posted.some(message => message.type === 'downloadError' && message.field === 'NINJA' && /network down/.test(message.message)));
    await f.view.receive({ command: 'download', field: 'PYTHON3' });
    assert.ok(f.posted.some(message => message.type === 'downloadError' && message.field === 'PYTHON3' && /当前平台/.test(message.message)));
  } finally { toolDownloads.installComponent = original; }
});

test('installing extension dependencies reports status and re-detects the environment', async () => {
  const f = viewFixture({ installed: [] });
  const state = { installed: [] };
  f.vscode.extensions.getExtension = id => (state.installed.includes(id) ? { id } : undefined);
  f.vscode.commands.executeCommand = async (command, id) => {
    assert.equal(command, 'workbench.extensions.installExtension');
    state.installed.push(id);
  };
  await f.view.receive({ command: 'installDependencies', values: {}, changedFields: [] });
  assert.deepEqual(state.installed, ['ms-vscode.cmake-tools', 'marus25.cortex-debug']);
  const status = f.posted.find(message => message.type === 'extensions');
  assert.ok(status.extensions.every(item => item.installed));
  assert.ok(f.executed.some(entry => entry.command === 'detectEnvironment'));
});

test('toolchain downloads use the selected HPM_SDK_TOOLCHAIN_VARIANT and its install directory', async t => {
  if (!toolDownloads.artifactFor('GNURISCV_TOOLCHAIN_PATH', process.platform, process.arch, 'nds-gcc')) { t.skip('Andes download unavailable on this platform'); return; }
  const original = toolDownloads.installComponent;
  const calls = [];
  toolDownloads.installComponent = async (field, destination, options) => {
    calls.push({ field, destination, variant: options.variant });
    return { value: `${destination}/bin`, variant: options.variant };
  };
  try {
    const f = viewFixture();
    await f.view.receive({ command: 'download', field: 'GNURISCV_TOOLCHAIN_PATH', values: { HPM_SDK_TOOLCHAIN_VARIANT: 'nds-gcc' }, changedFields: [] });
    assert.equal(f.prompts.length, 1);
    assert.equal(f.prompts[0].title, '下载 Andes 工具链');
    assert.equal(f.prompts[0].value, toolDownloads.defaultDestination('GNURISCV_TOOLCHAIN_PATH', 'nds-gcc'));
    assert.ok(f.prompts[0].value.endsWith('andes-toolchain'));
    assert.deepEqual(calls, [{ field: 'GNURISCV_TOOLCHAIN_PATH', destination: f.prompts[0].value, variant: 'nds-gcc' }]);
    const done = f.posted.find(message => message.type === 'downloadDone');
    assert.equal(done.variant, 'nds-gcc');
  } finally { toolDownloads.installComponent = original; }
});

test('choosing ZCC downloads and installs the OS installer into the selected directory', async t => {
  const originalInstall = toolDownloads.installComponent;
  const originalFind = toolDownloads.findInstalledZcc;
  const calls = [];
  toolDownloads.findInstalledZcc = async () => null;
  toolDownloads.installComponent = async (field, destination, options) => {
    calls.push({ field, destination, variant: options.variant });
    return { value: destination, variant: 'zcc' };
  };
  try {
    const destination = path.join(path.parse(process.cwd()).root, 'zcc-install');
    const f = viewFixture({ answers: [destination] });
    await f.view.receive({ command: 'download', field: 'GNURISCV_TOOLCHAIN_PATH', values: { HPM_SDK_TOOLCHAIN_VARIANT: 'zcc' }, changedFields: [] });
    assert.equal(f.prompts.length, 1);
    assert.equal(f.prompts[0].title, '下载 ZCC 工具链');
    assert.match(f.prompts[0].prompt, /下载并安装/);
    assert.equal(f.prompts[0].value, toolDownloads.defaultDestination('GNURISCV_TOOLCHAIN_PATH', 'zcc'));
    assert.deepEqual(calls, [{ field: 'GNURISCV_TOOLCHAIN_PATH', destination, variant: 'zcc' }]);
    const done = f.posted.find(message => message.type === 'downloadDone');
    assert.equal(done.variant, 'zcc');
    assert.equal(done.value, destination);
  } finally { toolDownloads.installComponent = originalInstall; toolDownloads.findInstalledZcc = originalFind; }
});

test('an existing ZCC installation is filled without downloading again', async t => {
  const originalInstall = toolDownloads.installComponent;
  const originalFind = toolDownloads.findInstalledZcc;
  let called = false;
  toolDownloads.findInstalledZcc = async () => ({ value: '/opt/zcc', variant: 'zcc' });
  toolDownloads.installComponent = async () => { called = true; return { value: '' }; };
  try {
    const f = viewFixture();
    await f.view.receive({ command: 'download', field: 'GNURISCV_TOOLCHAIN_PATH', values: { HPM_SDK_TOOLCHAIN_VARIANT: 'zcc' }, changedFields: [] });
    assert.equal(called, false);
    assert.equal(f.prompts.length, 0);
    const done = f.posted.find(message => message.type === 'downloadDone');
    assert.equal(done.value, '/opt/zcc');
    assert.equal(done.variant, 'zcc');
    assert.equal(done.existing, true);
  } finally { toolDownloads.installComponent = originalInstall; toolDownloads.findInstalledZcc = originalFind; }
});

test('ZCC on an unsupported platform opens the vendor download page', async t => {
  const original = toolDownloads.installComponent;
  let called = false;
  toolDownloads.installComponent = async () => { called = true; return { value: '' }; };
  try {
    const f = viewFixture();
    await f.view.download(['GNURISCV_TOOLCHAIN_PATH'], { variant: 'zcc', open: true, platform: 'darwin', arch: 'arm64' });
    assert.equal(called, false);
    assert.equal(f.prompts.length, 0);
    const guide = f.posted.find(message => message.type === 'downloadGuide');
    assert.ok(guide);
    assert.match(guide.url, /terapines\.com/);
    assert.match(guide.message, /兆松科技/);
    assert.deepEqual(f.opened.map(uri => uri.toString()), [guide.url]);
  } finally { toolDownloads.installComponent = original; }
});

test('batch download uses the selected variant directory for the toolchain', async t => {
  if (!toolDownloads.artifactFor('GNURISCV_TOOLCHAIN_PATH', process.platform, process.arch, 'nds-llvm')) { t.skip('Andes download unavailable on this platform'); return; }
  const original = toolDownloads.installComponent;
  const calls = [];
  toolDownloads.installComponent = async (field, destination, options) => {
    calls.push({ field, destination, variant: options.variant });
    return { value: destination, variant: options.variant };
  };
  try {
    const root = path.join(path.parse(process.cwd()).root, 'batch-root');
    const f = viewFixture({ answers: [root] });
    await f.view.receive({ command: 'downloadMissing', fields: ['NINJA', 'GNURISCV_TOOLCHAIN_PATH'], values: { HPM_SDK_TOOLCHAIN_VARIANT: 'nds-llvm' }, changedFields: [] });
    assert.equal(f.prompts.length, 1);
    assert.match(f.prompts[0].prompt, /ninja、andes-toolchain/);
    assert.deepEqual(calls, [
      { field: 'NINJA', destination: path.join(root, 'ninja'), variant: '' },
      { field: 'GNURISCV_TOOLCHAIN_PATH', destination: path.join(root, 'andes-toolchain'), variant: 'nds-llvm' }
    ]);
  } finally { toolDownloads.installComponent = original; }
});

test('a batch containing ZCC installs the toolchain together with the other tools', async t => {
  const originalInstall = toolDownloads.installComponent;
  const originalFind = toolDownloads.findInstalledZcc;
  const calls = [];
  toolDownloads.findInstalledZcc = async () => null;
  toolDownloads.installComponent = async (field, destination, options) => {
    calls.push({ field, destination, variant: options.variant });
    return { value: destination, variant: options.variant };
  };
  try {
    const root = path.join(path.parse(process.cwd()).root, 'batch-root');
    const f = viewFixture({ answers: [root] });
    await f.view.receive({ command: 'downloadMissing', fields: ['NINJA', 'GNURISCV_TOOLCHAIN_PATH'], values: { HPM_SDK_TOOLCHAIN_VARIANT: 'zcc' }, changedFields: [] });
    assert.equal(f.prompts.length, 1);
    assert.match(f.prompts[0].prompt, /ninja、zcc/);
    assert.deepEqual(calls, [
      { field: 'NINJA', destination: path.join(root, 'ninja'), variant: '' },
      { field: 'GNURISCV_TOOLCHAIN_PATH', destination: path.join(root, 'zcc'), variant: 'zcc' }
    ]);
  } finally { toolDownloads.installComponent = originalInstall; toolDownloads.findInstalledZcc = originalFind; }
});

test('check and autoSave forward the explicit variant flag', async () => {
  const f = viewFixture();
  const checked = [];
  f.explorer.validateEnvironment = async (values, options) => { checked.push({ values, options }); return { valid: true, values, errors: {} }; };
  await f.view.receive({ command: 'check', values: { HPM_SDK_TOOLCHAIN_VARIANT: 'zcc' }, changedFields: ['HPM_SDK_TOOLCHAIN_VARIANT'], strictVariant: true });
  assert.equal(checked.length, 1);
  assert.equal(checked[0].options.strictVariant, true);
  await f.view.receive({ command: 'autoSave', values: { HPM_SDK_TOOLCHAIN_VARIANT: 'zcc' }, changedFields: ['HPM_SDK_TOOLCHAIN_VARIANT'], strictVariant: true });
  const saved = f.executed.find(entry => entry.command === 'saveEnvironment');
  assert.equal(saved.payload.strictVariant, true);
  assert.equal(saved.payload.values.HPM_SDK_TOOLCHAIN_VARIANT, 'zcc');
});

test('creating a project from the environment page delegates to the explorer command', async () => {
  const f = viewFixture();
  await f.view.receive({ command: 'createProject' });
  assert.ok(f.executed.some(entry => entry.command === 'createProject'));
  assert.ok(f.posted.some(message => message.type === 'environment'));
});
