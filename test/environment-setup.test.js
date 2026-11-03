'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EnvironmentSetup } = require('../src/environment-setup');
const { createEnvironmentPlan } = require('../src/environment');

function store() { const values = new Map(); return { get: (key, fallback) => values.has(key) ? values.get(key) : fallback, async update(key, value) { if (value === undefined) values.delete(key); else values.set(key, value); } }; }
function fixture({ missing = false, installed = true, folderAvailable = true } = {}) {
  const values = { HPM_SDK_BASE: 'D:/sdk', GNURISCV_TOOLCHAIN_PATH: 'D:/toolchain', CMAKE: 'D:/cmake.exe', NINJA: 'D:/ninja.exe', PYTHON3: 'D:/python.exe', OPENOCD: missing ? '' : 'D:/openocd.exe', HPM_SDK_TOOLCHAIN_VARIANT: 'gcc' };
  const folder = { uri: { fsPath: 'D:/sdk', toString: () => 'file:///D:/sdk' } };
  let cmakeValues = { cmakePath: values.CMAKE, environment: { ...values }, configureSettings: {} };
  const plugin = {};
  const notifications = [];
  const context = { workspaceState: store(), globalState: store() };
  let saves = 0;
  const explorer = {
    folder: folderAvailable ? folder : undefined, selection: { toolchain: values.GNURISCV_TOOLCHAIN_PATH },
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
    window: { async showWarningMessage(message) { notifications.push(message); } }
  };
  const setup = new EnvironmentSetup(explorer, context, vscode, { discover: async () => ({ values: { ...values }, errors: {}, packages: [], packageRoot: '' }) });
  return { setup, explorer, values, context, vscode, notifications, saves: () => saves };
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

test('an unrelated workspace is not silently configured as an SDK at startup', async () => {
  const f = fixture({ folderAvailable: false });
  await f.setup.startup();
  assert.equal(f.setup.state.status, 'unconfigured');
  assert.equal(f.saves(), 0);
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
    const base = options.packageRoot || 'D:/sdk_env';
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
  assert.equal(result.values.NINJA, 'D:/sdk_env/NINJA');
  assert.equal(result.values.PYTHON3, 'D:/sdk_env/PYTHON3');
  assert.equal(result.values.HPM_SDK_BASE, 'D:/sdk');
  assert.deepEqual(calls[0].pinned, {});
  assert.deepEqual(f.setup.preferences().manual, {});
});

test('only edited fields are saved as manual and survive reconstruction and automatic rescanning', async () => {
  const f = fixture();
  const calls = bundleDiscovery(f);
  await f.setup.detect();
  const selected = await f.setup.saveUser({ ...f.values, NINJA: 'D:/custom/ninja.exe' }, ['NINJA']);
  assert.equal(selected.values.NINJA, 'D:/custom/ninja.exe');
  assert.deepEqual(f.setup.preferences().manual, { NINJA: 'D:/custom/ninja.exe' });
  const restarted = new EnvironmentSetup(f.explorer, f.context, f.vscode, { discover: f.setup.discover });
  assert.equal((await restarted.startup()).values.NINJA, 'D:/custom/ninja.exe');
  const rescanned = await restarted.detect({ values: { ...f.values }, changedFields: [], scan: true });
  assert.equal(rescanned.values.NINJA, 'D:/custom/ninja.exe');
  assert.equal(rescanned.values.PYTHON3, 'D:/sdk_env/PYTHON3');
  assert.equal(calls.at(-1).pinned.NINJA, true);
  assert.equal(calls.at(-1).pinned.PYTHON3, undefined);
});

test('choosing an external toolchain remembers its path and variant without pinning other tools', async () => {
  const f = fixture();
  bundleDiscovery(f);
  await f.setup.detect();
  const selected = await f.setup.saveUser({ ...f.values, GNURISCV_TOOLCHAIN_PATH: 'D:/Terapines/ZCC', HPM_SDK_TOOLCHAIN_VARIANT: 'zcc' }, ['GNURISCV_TOOLCHAIN_PATH']);
  assert.equal(selected.valid, true);
  assert.deepEqual(f.setup.preferences().manual, { GNURISCV_TOOLCHAIN_PATH: 'D:/Terapines/ZCC', HPM_SDK_TOOLCHAIN_VARIANT: 'zcc' });
  const next = await f.setup.detect({ scan: true });
  assert.equal(next.values.GNURISCV_TOOLCHAIN_PATH, 'D:/Terapines/ZCC');
  assert.equal(next.values.HPM_SDK_TOOLCHAIN_VARIANT, 'zcc');
  assert.equal(next.values.CMAKE, 'D:/sdk_env/CMAKE');
});

test('explicit package selection refreshes tools and clears their overrides while retaining the SDK', async () => {
  const f = fixture();
  bundleDiscovery(f);
  await f.setup.detect();
  await f.setup.saveUser({ ...f.values, HPM_SDK_BASE: 'D:/source-sdk', NINJA: 'D:/custom/ninja.exe' }, ['HPM_SDK_BASE', 'NINJA']);
  const next = await f.setup.detect({ packageRoot: 'D:/sdk_env_second', scan: true });
  assert.equal(next.values.HPM_SDK_BASE, 'D:/source-sdk');
  assert.equal(next.values.NINJA, 'D:/sdk_env_second/NINJA');
  assert.equal(next.values.PYTHON3, 'D:/sdk_env_second/PYTHON3');
  assert.deepEqual(f.setup.preferences().manual, { HPM_SDK_BASE: 'D:/source-sdk' });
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
  f.explorer.cmakeValues().configureSettings.CMAKE_MAKE_PROGRAM = 'D:/external-edit/ninja.exe';
  f.values.NINJA = 'D:/external-edit/ninja.exe';
  const result = await f.setup.detect({ scan: true });
  assert.equal(result.values.NINJA, 'D:/external-edit/ninja.exe');
  assert.deepEqual(f.setup.preferences().manual, { NINJA: 'D:/external-edit/ninja.exe' });
});

test('a package choice that still needs correction does not resurrect old manual tool overrides', async () => {
  const f = fixture();
  bundleDiscovery(f);
  await f.setup.detect();
  await f.setup.saveUser({ ...f.values, NINJA: 'D:/custom/ninja.exe' }, ['NINJA']);
  const discover = f.setup.discover;
  f.setup.discover = async options => { const found = await discover(options); found.values.OPENOCD = ''; return found; };
  const rejected = await f.setup.detect({ packageRoot: 'D:/sdk_env_second' });
  assert.equal(rejected.valid, false);
  assert.deepEqual(f.setup.preferences().manual, {});
  assert.equal(f.setup.preferences().packageRoot, 'D:/sdk_env_second');
  f.setup.discover = discover;
  const corrected = await f.setup.saveUser({ ...rejected.values, OPENOCD: 'D:/manual-openocd.exe' }, ['OPENOCD']);
  assert.equal(corrected.valid, true);
  assert.equal(corrected.values.NINJA, 'D:/sdk_env_second/NINJA');
  assert.equal(corrected.values.OPENOCD, 'D:/manual-openocd.exe');
});
