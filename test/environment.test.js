'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { resolveExecutable, validateEnvironment, createEnvironmentPlan, mergeEnvironment } = require('../src/environment');

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'hpm-explorer-env-'));
  t.after(async () => {
    if (path.dirname(root) !== os.tmpdir() || !path.basename(root).startsWith('hpm-explorer-env-')) throw new Error('Unexpected cleanup target');
    await fs.rm(root, { recursive: true, force: true });
  });
  const suffix = process.platform === 'win32' ? '.exe' : '';
  async function file(relative, content = 'fixture') { const name = path.join(root, relative); await fs.mkdir(path.dirname(name), { recursive: true }); await fs.writeFile(name, content); return name; }
  await file('sdk/cmake/application.cmake');
  await file('compiler/bin/riscv32-unknown-elf-gcc' + suffix);
  for (const name of ['cmake','ninja','python','openocd']) await file('tools/bin/' + name + suffix);
  const values = { HPM_SDK_BASE: path.join(root,'sdk'), GNURISCV_TOOLCHAIN_PATH: path.join(root,'compiler'), CMAKE: path.join(root,'tools'), NINJA: path.join(root,'tools','bin'), PYTHON3: path.join(root,'tools','bin','python'+suffix), OPENOCD:path.join(root,'tools','bin','openocd'+suffix), HPM_SDK_TOOLCHAIN_VARIANT:'gcc' };
  return { root, values, file, suffix };
}

test('environment validation accepts tool files, directories and bin subdirectories', async t => {
  const { root, values } = await fixture(t);
  const result = await validateEnvironment(values, { workspaceRoot: root, execute: false });
  assert.equal(result.valid, true, JSON.stringify(result.errors));
  assert.match(result.values.CMAKE, /tools\/bin\/cmake/);
  assert.match(result.values.NINJA, /tools\/bin\/ninja/);
  assert.match(result.values.OPENOCD, /tools\/bin\/openocd/);
});

test('invalid SDK, compiler variant and missing tools are reported per field', async t => {
  const { root, values } = await fixture(t);
  const result = await validateEnvironment({ ...values, HPM_SDK_BASE:root, CMAKE:'missing-cmake', GNURISCV_TOOLCHAIN_PATH:path.join(root,'missing-compiler'), HPM_SDK_TOOLCHAIN_VARIANT:'nds-gcc' }, { workspaceRoot:root, environment:{PATH:''}, execute:false });
  assert.equal(result.valid, false);
  assert.ok(result.errors.HPM_SDK_BASE);
  assert.ok(result.errors.CMAKE);
  assert.ok(result.errors.GNURISCV_TOOLCHAIN_PATH);
});

test('environment plan pins CMake, Ninja and SDK Python, preserves custom settings, and does not mutate input', async t => {
  const { root, values } = await fixture(t);
  const checked = await validateEnvironment(values, { workspaceRoot:root, execute:false });
  const before = { configureArgs:['-DCMAKE_MAKE_PROGRAM=old-ninja','-D','python_exec=old-python','-DCUSTOM=ON'], configureSettings:{CUSTOM:'keep'}, configureEnvironment:{EXTRA:'keep'}, environment:{OTHER:'keep'} };
  const plan = createEnvironmentPlan(checked.values, before);
  assert.equal(plan.generator,'Ninja');
  assert.deepEqual(plan.configureArgs,['-DCUSTOM=ON']);
  assert.equal(plan.cmakePath,checked.values.CMAKE);
  assert.equal(plan.configureSettings.CMAKE_MAKE_PROGRAM,checked.values.NINJA);
  assert.equal(plan.configureSettings.python_exec,checked.values.PYTHON3);
  assert.equal(plan.configureSettings.CUSTOM,'keep');
  assert.equal(plan.environment.OTHER,'keep');
  assert.equal(plan.configureEnvironment.EXTRA,'keep');
  assert.equal(plan.buildDirectory,path.join(root,'sdk','build').replace(/\\/g,'/'));
  assert.match(plan.environment.PATH,/\$\{env:PATH\}/);
  assert.deepEqual(before.configureSettings,{CUSTOM:'keep'});
  assert.equal(createEnvironmentPlan(checked.values,plan).environment.PATH,plan.environment.PATH);
});

test('executable detection expands workspace paths and finds commands on PATH', async t => {
  const { root, suffix } = await fixture(t);
  const direct = await resolveExecutable('${workspaceFolder}/tools', ['cmake'], {workspaceRoot:root});
  const fromPath = await resolveExecutable('cmake', ['cmake'], {workspaceRoot:root,environment:{PATH:path.join(root,'tools','bin')}});
  assert.equal(direct,fromPath);
  assert.ok(direct.endsWith('cmake'+suffix));
});


test('saving the environment removes legacy duplicates while preserving user stage-specific variables', async t => {
  const { root, values } = await fixture(t);
  const { values: checked } = await validateEnvironment(values, { workspaceRoot: root, execute: false });
  checked.OPENOCD = path.join(root, 'tools', 'openocd.exe').replace(/\\/g, '/');
  const before = {
    environment: { COMMON: 'keep', SHARED: 'common', OPENOCD: 'old' },
    configureEnvironment: { EXTRA: 'keep', SHARED: 'configure', HPM_SDK_BASE: 'old', GNURISCV_TOOLCHAIN_PATH: 'old', HPM_SDK_TOOLCHAIN_VARIANT: 'old', CMAKE: 'old', NINJA: 'old', PYTHON3: 'old', OPENOCD: 'old', OPENOCD_SCRIPTS: 'old' }
  };
  const original = JSON.stringify(before);
  const plan = createEnvironmentPlan(checked, before);
  assert.deepEqual(plan.configureEnvironment, { EXTRA: 'keep', SHARED: 'configure' });
  for (const key of ['HPM_SDK_BASE', 'GNURISCV_TOOLCHAIN_PATH', 'HPM_SDK_TOOLCHAIN_VARIANT', 'CMAKE', 'NINJA', 'PYTHON3', 'OPENOCD']) {
    assert.equal(plan.environment[key], checked[key].replace(/\\/g, '/'));
  }
  assert.equal(plan.environment.OPENOCD_SCRIPTS, path.join(root, 'sdk', 'boards', 'openocd').replace(/\\/g, '/'));
  assert.equal(plan.environment.SHARED, 'common');
  assert.equal(JSON.stringify(before), original);
  assert.deepEqual(createEnvironmentPlan(checked, plan), plan);
  const withoutOpenOcd = createEnvironmentPlan({ ...checked, OPENOCD: '' }, plan);
  assert.equal(withoutOpenOcd.environment.OPENOCD, undefined);
  assert.equal(withoutOpenOcd.environment.OPENOCD_SCRIPTS, undefined);
});


test('OpenOCD is required and a missing program prevents a complete environment', async t => {
  const { root, values } = await fixture(t);
  const result = await validateEnvironment({ ...values, OPENOCD: '' }, { workspaceRoot: root, environment: { PATH: '' }, execute: false });
  assert.equal(result.valid, false);
  assert.ok(result.errors.OPENOCD);
});


test('Windows PATH spelling preserves the configure-stage override during automatic discovery', () => {
  if (process.platform !== 'win32') return;
  const merged = mergeEnvironment({ Path: 'system' }, { PATH: 'common' }, { Path: 'configure' });
  assert.deepEqual(merged, { PATH: 'configure' });
});


test('choosing a ZCC directory corrects stale gcc selection and persists zcc for the SDK', async t => {
  const { root, values, file, suffix } = await fixture(t);
  await file('zcc/bin/zcc' + suffix);
  const result = await validateEnvironment({ ...values, GNURISCV_TOOLCHAIN_PATH: path.join(root, 'zcc'), HPM_SDK_TOOLCHAIN_VARIANT: 'gcc' }, { workspaceRoot: root, execute: false });
  assert.equal(result.valid, true, JSON.stringify(result.errors));
  assert.equal(result.values.HPM_SDK_TOOLCHAIN_VARIANT, 'zcc');
  assert.ok(result.toolchain.compiler.endsWith('zcc' + suffix));
  const plan = createEnvironmentPlan(result.values);
  assert.equal(plan.environment.HPM_SDK_TOOLCHAIN_VARIANT, 'zcc');
  assert.equal(plan.environment.GNURISCV_TOOLCHAIN_PATH, path.join(root, 'zcc').replace(/\\/g, '/'));
});

test('Andes GCC and LLVM are inferred from real compiler filenames rather than a previous gcc default', async t => {
  const { root, values, file, suffix } = await fixture(t);
  for (const [variant, executable] of [['nds-gcc', 'riscv32-elf-gcc'], ['nds-llvm', 'riscv32-elf-clang']]) {
    await file(`${variant}/bin/${executable}${suffix}`);
    const result = await validateEnvironment({ ...values, GNURISCV_TOOLCHAIN_PATH: path.join(root, variant), HPM_SDK_TOOLCHAIN_VARIANT: 'gcc' }, { workspaceRoot: root, execute: false });
    assert.equal(result.valid, true, JSON.stringify(result.errors));
    assert.equal(result.values.HPM_SDK_TOOLCHAIN_VARIANT, variant);
    assert.ok(result.toolchain.compiler.endsWith(executable + suffix));
  }
});

test('a compatible manual Andes variant is retained when the folder includes GCC and LLVM', async t => {
  const { root, values, file, suffix } = await fixture(t);
  await file('andes/bin/riscv32-elf-gcc' + suffix);
  await file('andes/bin/riscv32-elf-clang' + suffix);
  const requested = { ...values, GNURISCV_TOOLCHAIN_PATH: path.join(root, 'andes'), HPM_SDK_TOOLCHAIN_VARIANT: 'nds-llvm' };
  const result = await validateEnvironment(requested, { workspaceRoot: root, execute: false });
  assert.equal(result.valid, true);
  assert.equal(result.values.HPM_SDK_TOOLCHAIN_VARIANT, 'nds-llvm');
  const ambiguous = await validateEnvironment({ ...requested, HPM_SDK_TOOLCHAIN_VARIANT: 'gcc' }, { workspaceRoot: root, execute: false });
  assert.equal(ambiguous.valid, false);
  assert.match(ambiguous.errors.HPM_SDK_TOOLCHAIN_VARIANT, /Andes GCC.*Andes LLVM/);
  assert.equal(ambiguous.errors.GNURISCV_TOOLCHAIN_PATH, undefined);
});

test('compiler files and bin directories normalize to a toolchain root, and switching back to GCC updates the variant', async t => {
  const { root, values, file, suffix } = await fixture(t);
  const executable = await file('zcc/bin/zcc' + suffix);
  for (const value of [executable, path.dirname(executable)]) {
    const result = await validateEnvironment({ ...values, GNURISCV_TOOLCHAIN_PATH: value }, { workspaceRoot: root, execute: false });
    assert.equal(result.valid, true);
    assert.equal(result.values.GNURISCV_TOOLCHAIN_PATH, path.join(root, 'zcc'));
    assert.equal(result.values.HPM_SDK_TOOLCHAIN_VARIANT, 'zcc');
  }
  const gcc = await validateEnvironment({ ...values, HPM_SDK_TOOLCHAIN_VARIANT: 'zcc' }, { workspaceRoot: root, execute: false });
  assert.equal(gcc.valid, true);
  assert.equal(gcc.values.HPM_SDK_TOOLCHAIN_VARIANT, 'gcc');
});

test('toolchain errors distinguish an unknown compiler folder from an SDK that lacks support', async t => {
  const { root, values, file, suffix } = await fixture(t);
  const unknown = await validateEnvironment({ ...values, GNURISCV_TOOLCHAIN_PATH: path.join(root, 'unknown') }, { workspaceRoot: root, execute: false });
  assert.match(unknown.errors.GNURISCV_TOOLCHAIN_PATH, /GCC、ZCC 或 Andes/);
  await file('zcc/bin/zcc' + suffix);
  await file('sdk/cmake/toolchain.cmake', 'if(TOOLCHAIN_VARIANT STREQUAL "gcc")\nendif()');
  const unsupported = await validateEnvironment({ ...values, GNURISCV_TOOLCHAIN_PATH: path.join(root, 'zcc') }, { workspaceRoot: root, execute: false });
  assert.equal(unsupported.valid, false);
  assert.equal(unsupported.errors.GNURISCV_TOOLCHAIN_PATH, undefined);
  assert.match(unsupported.errors.HPM_SDK_TOOLCHAIN_VARIANT, /当前 SDK 不支持/);
});
