'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EnvironmentSetup } = require('../src/environment-setup');
const { createEnvironmentPlan } = require('../src/environment');

const ROOT = process.platform === 'win32' ? 'D:/' : '/';
const P = value => ROOT + value;

function store() { const values = new Map(); return { get: (key, fallback) => values.has(key) ? values.get(key) : fallback, async update(key, value) { if (value === undefined) values.delete(key); else values.set(key, value); } }; }
function fixture({ missing = false, installed = true, folderAvailable = true, nonSdk = false } = {}) {
  const values = { HPM_SDK_BASE: P('sdk'), GNURISCV_TOOLCHAIN_PATH: P('toolchain'), CMAKE: P('cmake.exe'), NINJA: P('ninja.exe'), PYTHON3: P('python.exe'), OPENOCD: missing ? '' : P('openocd.exe'), HPM_SDK_TOOLCHAIN_VARIANT: 'gcc' };
  const folder = { uri: { fsPath: P('sdk'), toString: () => 'file:///D:/sdk' } };
  let cmakeValues = { cmakePath: values.CMAKE, environment: { ...values }, configureSettings: {} };
  const plugin = {};
  const notifications = [];
  const infos = [];
  const context = { workspaceState: store(), globalState: store() };
  let saves = 0;
  const explorer = {
    folder: folderAvailable ? folder : undefined, selection: { toolchain: values.GNURISCV_TOOLCHAIN_PATH },
    isSdkWorkspace: !nonSdk, workspaceKind: nonSdk ? 'empty' : 'sdk',
    publish() {}, output: { appendLine() {} }, targetTriplet: () => 'riscv32-unknown-elf',
    async getEnvironmentDraft() { return { values: { ...values } }; },
    environmentRegistration: () => ({ reloadRequired: false }),
    async validateEnvironment(candidate) { const errors = candidate.OPENOCD ? {} : { OPENOCD: '找不到 OpenOCD' }; return { valid: !Object.keys(errors).length, values: { ...candidate }, errors }; },
    cmakeValues: () => cmakeValues,
    async saveEnvironment(candidate) { saves++; Object.assign(values, candidate); cmakeValues = createEnvironmentPlan(candidate, cmakeValues); Object.assign(plugin, { sdkPath: candidate.HPM_SDK_BASE, pythonPath: candidate.PYTHON3, openocdPath: candidate.OPENOCD }); return { valid: true, values: candidate, errors: {}, saved: true }; },
    openEnvironment() {}
  };
  const vscode = {
    workspace: { workspaceFolders: [folder], getConfiguration(section) { const source = section === 'cmake' ? cmakeValues : plugin; return { get: (key, fallback) => source[key] ?? fallback, inspect: key => ({ workspaceValue: source[key] }) }; } },
    extensions: { getExtension: () => installed ? {} : undefined },
    window: {
      async showWarningMessage(message) { notifications.push(message); },
      async showInformationMessage(message, ...buttons) { infos.push({ message, buttons }); return undefined; }
    }
  };
  const setup = new EnvironmentSetup(explorer, context, vscode, { discover: async () => ({ values: { ...values }, errors: {}, packages: [], packageRoot: '' }) });
  return { setup, explorer, values, context, vscode, notifications, infos, saves: () => saves };
}

test('complete validated environments automatically save once and repeated startup checks do not rewrite settings', async () => {
  const f = fixture();
  assert.equal((await f.setup.detect()).valid, true);
  assert.equal(f.saves(), 1);
  assert.equal(f.setup.state.status, 'ready');
  assert.equal((await f.setup.detect()).valid, true);
  assert.equal(f.saves(), 1);
  assert.equal(f.notifications.length, 0);
});

test('a missing field never saves and repeated warnings are suppressed', async () => {
  const f = fixture({ missing: true });
  assert.equal((await f.setup.detect()).valid, false);
  assert.equal(f.saves(), 0);
  assert.equal(f.setup.state.status, 'missing');
  assert.ok(f.setup.state.errors.OPENOCD);
  await f.setup.detect();
  assert.equal(f.notifications.length, 1);
});

test('missing CMake Tools prevents automatic writes and provides an actionable reason', async () => {
  const f = fixture({ installed: false });
  const result = await f.setup.detect();
  assert.equal(result.valid, false);
  assert.match(result.errors._extension, /CMake Tools/);
  assert.equal(f.saves(), 0);
});

test('a non-SDK workspace auto-detects and saves the environment at startup and notifies once', async () => {
  const f = fixture({ nonSdk: true });
  const result = await f.setup.startup();
  assert.equal(result.valid, true);
  assert.equal(f.setup.state.status, 'ready');
  assert.equal(f.saves(), 1);
  assert.equal(f.notifications.length, 0);
  assert.equal(f.infos.length, 1);
  assert.ok(f.infos[0].message.includes(P('sdk')));
  assert.match(f.infos[0].message, /不是 HPM SDK 工作区/);
  assert.ok(f.infos[0].buttons.includes('打开环境配置'));
  await f.setup.startup();
  assert.equal(f.infos.length, 1);
});

test('a non-SDK workspace without a configured environment warns at startup', async () => {
  const f = fixture({ nonSdk: true, missing: true });
  const result = await f.setup.startup();
  assert.equal(result.valid, false);
  assert.equal(f.setup.state.status, 'missing');
  assert.equal(f.saves(), 0);
  assert.equal(f.infos.length, 0);
  assert.equal(f.notifications.length, 1);
  assert.match(f.notifications[0], /不是 HPM SDK 工作区/);
  assert.match(f.notifications[0], /未就绪/);
});

test('manual edits in a non-SDK workspace are saved and reload without another automatic notice', async () => {
  const f = fixture({ nonSdk: true });
  await f.setup.startup();
  assert.equal(f.infos.length, 1);
  const saved = await f.setup.saveUser({ ...f.values, NINJA: P('custom/ninja.exe') }, ['NINJA']);
  assert.equal(saved.valid, true);
  assert.equal(saved.values.NINJA, P('custom/ninja.exe'));
  assert.equal(f.saves(), 2);
  assert.deepEqual(f.setup.preferences().manual, { NINJA: P('custom/ninja.exe') });
  assert.equal(f.infos.length, 1);
  const restarted = new EnvironmentSetup(f.explorer, f.context, f.vscode, { discover: f.setup.discover });
  const result = await restarted.startup();
  assert.equal(result.values.NINJA, P('custom/ninja.exe'));
  assert.equal(f.infos.length, 1);
});

test('SDK workspaces keep automatic detection silent on success', async () => {
  const f = fixture();
  const result = await f.setup.startup();
  assert.equal(result.valid, true);
  assert.equal(f.infos.length, 0);
  assert.equal(f.notifications.length, 0);
});

test('build readiness rejects incomplete environments without changing their settings', async () => {
  const f = fixture({ missing: true });
  await assert.rejects(f.setup.requireReady(), /SDK 环境未就绪/);
  assert.equal(f.saves(), 0);
});

test('an automatic save failure is reported and never shown as ready', async () => {
  const f = fixture();
  f.explorer.saveEnvironment = async () => { throw new Error('read-only settings'); };
  const result = await f.setup.detect();
  assert.equal(result.valid, false);
  assert.match(result.errors._global, /read-only/);
  assert.equal(f.setup.state.status, 'missing');
});


function bundleDiscovery(f) {
  const calls = [];
  f.setup.discover = async options => {
    calls.push(options);
    const base = options.packageRoot || P('sdk_env');
    const values = { ...options.fallback };
    for (const key of ['GNURISCV_TOOLCHAIN_PATH', 'CMAKE', 'NINJA', 'PYTHON3', 'OPENOCD']) {
      if (!options.pinned[key] || options.preferPackage) values[key] = base + '/' + key;
    }
    if (!options.pinned.HPM_SDK_TOOLCHAIN_VARIANT || options.preferPackage) values.HPM_SDK_TOOLCHAIN_VARIANT = 'gcc';
    return { values, errors: {}, packageRoot: base, packages: [base], sources: Object.fromEntries(['GNURISCV_TOOLCHAIN_PATH', 'CMAKE', 'NINJA', 'PYTHON3', 'OPENOCD'].map(key => [key, options.pinned[key] && !options.preferPackage ? 'manual' : 'package'])) };
  };
  return calls;
}

test('legacy valid settings and fully populated automatic form values do not become manual overrides', async () => {
  const f = fixture();
  const calls = bundleDiscovery(f);
  const result = await f.setup.detect({ values: { ...f.values }, changedFields: [], scan: true });
  assert.equal(result.valid, true);
  assert.equal(result.values.NINJA, P('sdk_env/NINJA'));
  assert.equal(result.values.PYTHON3, P('sdk_env/PYTHON3'));
  assert.equal(result.values.HPM_SDK_BASE, P('sdk'));
  assert.deepEqual(calls[0].pinned, {});
  assert.deepEqual(f.setup.preferences().manual, {});
});

test('only edited fields are saved as manual and survive reconstruction and automatic rescanning', async () => {
  const f = fixture();
  const calls = bundleDiscovery(f);
  await f.setup.detect();
  const selected = await f.setup.saveUser({ ...f.values, NINJA: P('custom/ninja.exe') }, ['NINJA']);
  assert.equal(selected.values.NINJA, P('custom/ninja.exe'));
  assert.deepEqual(f.setup.preferences().manual, { NINJA: P('custom/ninja.exe') });
  const restarted = new EnvironmentSetup(f.explorer, f.context, f.vscode, { discover: f.setup.discover });
  assert.equal((await restarted.startup()).values.NINJA, P('custom/ninja.exe'));
  const rescanned = await restarted.detect({ values: { ...f.values }, changedFields: [], scan: true });
  assert.equal(rescanned.values.NINJA, P('custom/ninja.exe'));
  assert.equal(rescanned.values.PYTHON3, P('sdk_env/PYTHON3'));
  assert.equal(calls.at(-1).pinned.NINJA, true);
  assert.equal(calls.at(-1).pinned.PYTHON3, undefined);
});

test('choosing an external toolchain remembers its path and variant without pinning other tools', async () => {
  const f = fixture();
  bundleDiscovery(f);
  await f.setup.detect();
  const selected = await f.setup.saveUser({ ...f.values, GNURISCV_TOOLCHAIN_PATH: P('Terapines/ZCC'), HPM_SDK_TOOLCHAIN_VARIANT: 'zcc' }, ['GNURISCV_TOOLCHAIN_PATH']);
  assert.equal(selected.valid, true);
  assert.deepEqual(f.setup.preferences().manual, { GNURISCV_TOOLCHAIN_PATH: P('Terapines/ZCC'), HPM_SDK_TOOLCHAIN_VARIANT: 'zcc' });
  const next = await f.setup.detect({ scan: true });
  assert.equal(next.values.GNURISCV_TOOLCHAIN_PATH, P('Terapines/ZCC'));
  assert.equal(next.values.HPM_SDK_TOOLCHAIN_VARIANT, 'zcc');
  assert.equal(next.values.CMAKE, P('sdk_env/CMAKE'));
});

test('explicit package selection refreshes tools and clears their overrides while retaining the SDK', async () => {
  const f = fixture();
  bundleDiscovery(f);
  await f.setup.detect();
  await f.setup.saveUser({ ...f.values, HPM_SDK_BASE: P('source-sdk'), NINJA: P('custom/ninja.exe') }, ['HPM_SDK_BASE', 'NINJA']);
  const next = await f.setup.detect({ packageRoot: P('sdk_env_second'), scan: true });
  assert.equal(next.values.HPM_SDK_BASE, P('source-sdk'));
  assert.equal(next.values.NINJA, P('sdk_env_second/NINJA'));
  assert.equal(next.values.PYTHON3, P('sdk_env_second/PYTHON3'));
  assert.deepEqual(f.setup.preferences().manual, { HPM_SDK_BASE: P('source-sdk') });
});

test('an invalid manual field is reported without being replaced by an available bundle tool or saved', async () => {
  const f = fixture();
  bundleDiscovery(f);
  await f.setup.detect();
  const before = f.saves();
  const result = await f.setup.saveUser({ ...f.values, OPENOCD: '' }, ['OPENOCD']);
  assert.equal(result.valid, false);
  assert.ok(result.errors.OPENOCD);
  assert.equal(f.saves(), before);
  assert.deepEqual(f.setup.preferences().manual, {});
});

test('explicit settings edits are recognized relative to the last automatic save', async () => {
  const f = fixture();
  bundleDiscovery(f);
  await f.setup.detect();
  f.explorer.cmakeValues().configureSettings.CMAKE_MAKE_PROGRAM = P('external-edit/ninja.exe');
  f.values.NINJA = P('external-edit/ninja.exe');
  const result = await f.setup.detect({ scan: true });
  assert.equal(result.values.NINJA, P('external-edit/ninja.exe'));
  assert.deepEqual(f.setup.preferences().manual, { NINJA: P('external-edit/ninja.exe') });
});

test('a package choice that still needs correction does not resurrect old manual tool overrides', async () => {
  const f = fixture();
  bundleDiscovery(f);
  await f.setup.detect();
  await f.setup.saveUser({ ...f.values, NINJA: P('custom/ninja.exe') }, ['NINJA']);
  const discover = f.setup.discover;
  f.setup.discover = async options => { const found = await discover(options); found.values.OPENOCD = ''; return found; };
  const rejected = await f.setup.detect({ packageRoot: P('sdk_env_second') });
  assert.equal(rejected.valid, false);
  assert.deepEqual(f.setup.preferences().manual, {});
  assert.equal(f.setup.preferences().packageRoot, P('sdk_env_second'));
  f.setup.discover = discover;
  const corrected = await f.setup.saveUser({ ...rejected.values, OPENOCD: P('manual-openocd.exe') }, ['OPENOCD']);
  assert.equal(corrected.valid, true);
  assert.equal(corrected.values.NINJA, P('sdk_env_second/NINJA'));
  assert.equal(corrected.values.OPENOCD, P('manual-openocd.exe'));
});

test('missing extension dependencies are installed automatically and only attempted once', async () => {
  const f = fixture({ installed: false });
  let present = false;
  const log = [];
  f.vscode.extensions.getExtension = id => (present ? { id } : undefined);
  f.vscode.commands = { async executeCommand(command, id) { assert.equal(command, 'workbench.extensions.installExtension'); log.push(id); if (id === 'ms-vscode.cmake-tools') present = true; } };
  const result = await f.setup.detect();
  assert.equal(result.valid, true);
  assert.deepEqual(log, ['ms-vscode.cmake-tools', 'marus25.cortex-debug']);
  assert.equal(f.saves(), 1);
  await f.setup.detect();
  assert.equal(log.length, 2);
});

test('a failed automatic dependency installation keeps the actionable CMake Tools error', async () => {
  const f = fixture({ installed: false });
  f.vscode.commands = { async executeCommand() { throw new Error('offline'); } };
  const result = await f.setup.detect();
  assert.equal(result.valid, false);
  assert.match(result.errors._extension, /CMake Tools/);
  assert.equal(f.saves(), 0);
});

test('an explicitly chosen toolchain variant is validated strictly and never reverted by discovery', async () => {
  const f = fixture();
  const validations = [];
  f.explorer.validateEnvironment = async (candidate, options) => {
    validations.push({ variant: candidate.HPM_SDK_TOOLCHAIN_VARIANT, strictVariant: options?.strictVariant });
    if (options?.strictVariant && candidate.HPM_SDK_TOOLCHAIN_VARIANT === 'zcc') {
      return { valid: false, values: { ...candidate }, errors: { HPM_SDK_TOOLCHAIN_VARIANT: '所选目录中没有 ZCC 编译器（检测到：GCC）' }, toolchain: { variant: '', candidates: [{ variant: 'gcc' }] } };
    }
    return { valid: true, values: { ...candidate }, errors: {} };
  };
  const discoveries = [];
  f.setup.discover = async options => {
    discoveries.push({ strictVariant: options.strictVariant, variant: options.fallback.HPM_SDK_TOOLCHAIN_VARIANT });
    return { values: options.fallback, errors: {}, packages: [], packageRoot: '', sources: {} };
  };
  const result = await f.setup.detect({ values: { ...f.values, HPM_SDK_TOOLCHAIN_VARIANT: 'zcc' }, changedFields: ['HPM_SDK_TOOLCHAIN_VARIANT'], strictVariant: true, scan: true });
  assert.equal(result.valid, false);
  assert.equal(result.values.HPM_SDK_TOOLCHAIN_VARIANT, 'zcc');
  assert.ok(result.errors.HPM_SDK_TOOLCHAIN_VARIANT);
  assert.ok(validations.length >= 2 && validations.every(item => item.strictVariant === true && item.variant === 'zcc'), JSON.stringify(validations));
  assert.deepEqual(discoveries, [{ strictVariant: true, variant: 'zcc' }]);
  assert.equal(f.saves(), 0);
});

test('an automatically matched toolchain directory is pinned and saved', async () => {
  const f = fixture();
  const root = P('auto-selected-gcc');
  let validations = 0;
  f.explorer.validateEnvironment = async candidate => {
    validations += 1;
    return { valid: true, values: { ...candidate, GNURISCV_TOOLCHAIN_PATH: root, HPM_SDK_TOOLCHAIN_VARIANT: 'gcc' }, errors: {}, toolchain: { root, variant: 'gcc', autoSelected: validations === 1, candidates: [{ variant: 'gcc' }] } };
  };
  const discovered = [];
  f.setup.discover = async options => {
    discovered.push({ pinned: options.pinned.GNURISCV_TOOLCHAIN_PATH, path: options.fallback.GNURISCV_TOOLCHAIN_PATH });
    return { values: { ...options.fallback }, errors: {}, packages: [], packageRoot: '' };
  };
  const result = await f.setup.saveUser({ ...f.values, HPM_SDK_TOOLCHAIN_VARIANT: 'gcc' }, ['HPM_SDK_TOOLCHAIN_VARIANT'], { strictVariant: true });
  assert.equal(result.valid, true, JSON.stringify(result.errors));
  assert.equal(result.values.GNURISCV_TOOLCHAIN_PATH, root);
  assert.equal(result.toolchain.autoSelected, true);
  assert.equal(f.saves(), 1);
  assert.deepEqual(discovered, [{ pinned: true, path: root }]);
  assert.equal(f.setup.preferences().manual.GNURISCV_TOOLCHAIN_PATH, root);
});

test('saveUser forwards strictVariant to detection', async () => {
  const f = fixture();
  const validations = [];
  f.explorer.validateEnvironment = async (candidate, options) => {
    validations.push(options?.strictVariant);
    return { valid: false, values: { ...candidate }, errors: { HPM_SDK_TOOLCHAIN_VARIANT: 'strict' } };
  };
  await f.setup.saveUser({ ...f.values, HPM_SDK_TOOLCHAIN_VARIANT: 'zcc' }, ['HPM_SDK_TOOLCHAIN_VARIANT'], { strictVariant: true });
  assert.ok(validations.length > 0 && validations.every(value => value === true), JSON.stringify(validations));
  assert.equal(f.saves(), 0);
});
