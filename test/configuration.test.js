'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { cleanArguments, getDefinitions, createPlan, MANAGED_SETTINGS, snapshotSettings, matchesPlan, applyPlan, restoreSnapshot } = require('../src/configuration');

const sdk = path.resolve('sdk');
const selection = {
  sample: { directory: path.join(sdk, 'samples', 'spi', 'master'), relativePath: 'samples/spi/master' },
  board: { name: 'hpm5100evk', searchPath: null }, memory: 'flash_xip', buildType: 'Debug', toolchain: 'D:/toolchain'
};

test('stored selection is not considered applied when CMake settings still point to an old sample', () => {
  const plan = createPlan(sdk, selection, {});
  assert.equal(matchesPlan(plan, { ...plan }), true);
  assert.equal(matchesPlan(plan, { ...plan, sourceDirectory: path.join(sdk, 'samples', 'cherryrb') }), false);
  assert.equal(matchesPlan(plan, { ...plan, configureSettings: { ...plan.configureSettings, BOARD: 'old-board' } }), false);
});

test('removes all spellings of managed definitions, retaining unrelated flags exactly', () => {
  const args = ['-DBOARD:STRING=old', '-D', 'HPM_BUILD_TYPE=ram', '-D CMAKE_BUILD_TYPE=Release', '--trace', '-DFEATURE=ON', '-D', 'CUSTOM=x', '-DBOARD_SEARCH_PATH=old'];
  assert.deepEqual(cleanArguments(args), ['--trace', '-DFEATURE=ON', '-D', 'CUSTOM=x']);
  assert.deepEqual(getDefinitions(args), { BOARD: 'old', HPM_BUILD_TYPE: 'ram', CMAKE_BUILD_TYPE: 'Release', FEATURE: 'ON', CUSTOM: 'x', BOARD_SEARCH_PATH: 'old' });
});

test('keeps SDK memory mode separate from CMake build type and preserves user settings', () => {
  const plan = createPlan(sdk, selection, {
    configureArgs: ['-DBOARD=old', '--trace', '-DFEATURE=ON'],
    configureSettings: { FEATURE: true, BOARD: 'old', BOARD_SEARCH_PATH: 'old' },
    configureEnvironment: { OTHER: 'keep', HPM_SDK_TOOLCHAIN_VARIANT: 'gcc', HPM_SDK_BASE: 'old' }
  });
  assert.deepEqual(plan.configureArgs, ['--trace', '-DFEATURE=ON']);
  assert.equal(plan.configureSettings.HPM_BUILD_TYPE, 'flash_xip');
  assert.equal(plan.configureSettings.CMAKE_BUILD_TYPE, 'debug');
  assert.equal(plan.configureSettings.BOARD_SEARCH_PATH, undefined);
  assert.equal(plan.configureSettings.FEATURE, true);
  assert.equal(plan.configureEnvironment.OTHER, 'keep');
  assert.equal(plan.environment.HPM_SDK_TOOLCHAIN_VARIANT, 'gcc');
  assert.equal(plan.useCMakePresets, 'never');
});

test('all configurations share SDK/build and changes are tracked by a stable signature', () => {
  const base = createPlan(sdk, selection, {});
  assert.equal(base.buildDirectory, path.join(sdk, 'build').replace(/\\/g, '/'));
  assert.equal(createPlan(sdk, selection, base).buildDirectory, base.buildDirectory);
  assert.equal(createPlan(sdk, selection, base).buildSignature, base.buildSignature);
  for (const other of [
    { ...selection, memory: 'ram' }, { ...selection, buildType: 'Release' },
    { ...selection, toolchain: 'D:/another-toolchain' },
    { ...selection, board: { name: 'hpm6800evk', searchPath: null } },
    { ...selection, sample: { directory: path.join(sdk, 'samples', 'i2c', 'master'), relativePath: 'samples/i2c/master' } }
  ]) {
    const plan = createPlan(sdk, other, {});
    assert.equal(plan.buildDirectory, base.buildDirectory);
    assert.notEqual(plan.buildSignature, base.buildSignature);
  }
});

test('custom board selection defines BOARD_SEARCH_PATH; switching back removes it', () => {
  const custom = createPlan(sdk, { ...selection, board: { name: 'custom', searchPath: path.join(sdk, 'extra') } }, {});
  assert.ok(custom.configureSettings.BOARD_SEARCH_PATH);
  assert.equal(createPlan(sdk, selection, custom).configureSettings.BOARD_SEARCH_PATH, undefined);
});

function fakeConfiguration(initial, failKey) {
  const values = { ...initial };
  let failed = false;
  return {
    values,
    inspect(key) { return { workspaceValue: values[key] }; },
    async update(key, value) {
      if (!failed && key === failKey) { failed = true; throw new Error('simulated settings write failure'); }
      if (value === undefined) delete values[key]; else values[key] = value;
    }
  };
}

test('partial settings write failure rolls back every managed key', async () => {
  const original = { sourceDirectory: 'old-source', configureArgs: ['-DBOARD=old'], configureOnEdit: true, configureSettings: { CUSTOM: 'keep' } };
  const fake = fakeConfiguration(original, 'configureSettings');
  await assert.rejects(applyPlan(fake, createPlan(sdk, selection, {}), 2, 'workspaceValue'), /simulated/);
  assert.deepEqual(fake.values, original);
});

test('restores absent settings by removing overrides, preserving unrelated settings', async () => {
  const fake = fakeConfiguration({ sourceDirectory: 'old', unrelated: true });
  const snapshot = snapshotSettings(fake, 'workspaceValue');
  await applyPlan(fake, createPlan(sdk, selection, {}), 2, 'workspaceValue');
  await restoreSnapshot(fake, snapshot, 2);
  assert.deepEqual(fake.values, { sourceDirectory: 'old', unrelated: true });
  assert.equal(Object.keys(snapshot).length, MANAGED_SETTINGS.length);
});

test('window-scoped active-folder preference uses workspace scope in multi-root workspaces', async () => {
  const calls = [];
  const fake = {
    inspect(key) { return { workspaceValue: key === 'autoSelectActiveFolder' ? true : undefined }; },
    async update(key, value, target) { calls.push({ key, value, target }); }
  };
  const snapshot = snapshotSettings(fake, 'workspaceFolderValue');
  assert.equal(snapshot.autoSelectActiveFolder.value, true);
  await applyPlan(fake, createPlan(sdk, selection, {}), 3, 'workspaceFolderValue');
  assert.equal(calls.find(call => call.key === 'autoSelectActiveFolder').target, 2);
  assert.equal(calls.find(call => call.key === 'sourceDirectory').target, 3);
});

test('applied state tolerates merged VS Code variant defaults and object key ordering', () => {
  const plan = createPlan(sdk, selection, {});
  const current = JSON.parse(JSON.stringify(plan));
  current.defaultVariants.buildType.choices.debug.long = 'Default debug description';
  current.defaultVariants.buildType.choices.minSizeRel = { short: 'MinSizeRel', buildType: 'MinSizeRel' };
  current.configureSettings = { CMAKE_BUILD_TYPE: 'debug', HPM_BUILD_TYPE: 'flash_xip', BOARD: 'hpm5100evk' };
  assert.equal(matchesPlan(plan, current), true);
});

test('reapplying a plan writes no unchanged settings; changing the board writes only its cache entry', async () => {
  const plan = createPlan(sdk, selection, {});
  const fake = fakeConfiguration(plan);
  const writes = [];
  const update = fake.update.bind(fake);
  fake.update = async (key, value) => { writes.push(key); await update(key, value); };
  await applyPlan(fake, plan, 2, 'workspaceValue');
  assert.deepEqual(writes, []);
  const switched = createPlan(sdk, { ...selection, board: { name: 'hpm6800evk', searchPath: null } }, plan);
  await applyPlan(fake, switched, 2, 'workspaceValue');
  assert.deepEqual(writes, ['configureSettings']);
  assert.equal(fake.values.configureSettings.BOARD, 'hpm6800evk');
});


test('Debug and Release labels use lowercase cache and active variants to match the SDK code model', () => {
  for (const label of ['Debug', 'Release']) {
    const plan = createPlan(sdk, { ...selection, buildType: label }, {});
    const expected = label.toLowerCase();
    assert.equal(plan.configureSettings.CMAKE_BUILD_TYPE, expected);
    assert.equal(plan.defaultVariants.buildType.default, expected);
    const variant = plan.defaultVariants.buildType.choices[expected];
    assert.equal(variant.short, label);
    assert.equal(variant.buildType, expected);
    assert.equal(plan.configureSettings.HPM_BUILD_TYPE, 'flash_xip');
  }
});


test('legacy SDK environment duplicates migrate once and SDK switches update configure and build together', () => {
  const before = {
    environment: { HPM_SDK_BASE: 'stale-common', GNURISCV_TOOLCHAIN_PATH: 'stale-toolchain', COMMON: 'keep', SHARED: 'common' },
    configureEnvironment: { HPM_SDK_BASE: 'old-sdk', GNURISCV_TOOLCHAIN_PATH: 'old-toolchain', HPM_SDK_TOOLCHAIN_VARIANT: 'gcc', CMAKE: 'chosen-cmake', EXTRA: 'configure-only', SHARED: 'configure' }
  };
  const original = JSON.stringify(before);
  const plan = createPlan(sdk, selection, before);
  assert.deepEqual(plan.configureEnvironment, { EXTRA: 'configure-only', SHARED: 'configure' });
  assert.equal(plan.environment.HPM_SDK_BASE, sdk.replace(/\\/g, '/'));
  assert.equal(plan.environment.GNURISCV_TOOLCHAIN_PATH, 'D:/toolchain');
  assert.equal(plan.environment.CMAKE, 'chosen-cmake');
  assert.equal(plan.environment.COMMON, 'keep');
  assert.equal(plan.environment.SHARED, 'common');
  assert.equal(JSON.stringify(before), original);
  assert.equal(createPlan(sdk, selection, plan).buildSignature, plan.buildSignature);
});


test('a newly created settings file rewrites every managed setting despite a stale VS Code cache', async () => {
  const plan = createPlan(sdk, selection, {});
  const fake = fakeConfiguration(plan);
  const writes = [];
  const update = fake.update.bind(fake);
  fake.update = async (key, value) => { writes.push(key); await update(key, value); };
  await applyPlan(fake, plan, 2, 'workspaceValue', { force: true });
  assert.deepEqual(writes, MANAGED_SETTINGS);
});

test('external project plans keep HPM_SDK_BASE but build inside the project root', () => {
  const projectRoot = path.resolve('workspace', 'my_app');
  const plan = createPlan(sdk, selection, {}, { projectRoot });
  assert.equal(plan.buildDirectory, path.join(projectRoot, 'build').replace(/\\/g, '/'));
  assert.equal(plan.buildRoot, projectRoot.replace(/\\/g, '/'));
  assert.equal(plan.environment.HPM_SDK_BASE, sdk.replace(/\\/g, '/'));
  assert.notEqual(plan.buildSignature, createPlan(sdk, selection, {}).buildSignature);
});

test('plans disable CMake Tools automatic kit scanning so Unspecified is used without a prompt', async () => {
  const plan = createPlan(sdk, selection, {});
  assert.equal(plan.enableAutomaticKitScan, false);
  assert.equal(MANAGED_SETTINGS[0], 'enableAutomaticKitScan');
  const fake = fakeConfiguration({});
  await applyPlan(fake, plan, 2, 'workspaceValue');
  assert.equal(fake.values.enableAutomaticKitScan, false);
  const snapshot = snapshotSettings(fake, 'workspaceValue');
  assert.deepEqual(snapshot.enableAutomaticKitScan, { exists: true, value: false });
  await restoreSnapshot(fake, snapshot, 2);
  assert.equal(fake.values.enableAutomaticKitScan, false);
});
