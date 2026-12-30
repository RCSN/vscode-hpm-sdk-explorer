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

test('Linux missing shared libraries are repaired before a tool is reported as broken', async t => {
  if (process.platform === 'win32') { t.skip('Linux shared library failure fixture'); return; }
  const { root, values } = await fixture(t);
  const script = '#!/bin/sh\necho "openocd: error while loading shared libraries: libhidapi-hidraw.so.0: cannot open shared object file: No such file or directory" >&2\nexit 127\n';
  await fs.writeFile(values.OPENOCD, script);
  await fs.chmod(values.OPENOCD, 0o755);
  const repaired = [];
  const result = await validateEnvironment(values, {
    workspaceRoot: root, environment: { PATH: '' }, execute: true, platform: 'linux',
    repairLibraries: async (executable, options) => {
      repaired.push({ executable, platform: options.platform });
      await fs.writeFile(executable, '#!/bin/sh\necho "Open On-Chip Debugger 0.12.0"\n');
      await fs.chmod(executable, 0o755);
      return { repaired: true, libraries: ['libhidapi-hidraw.so.0'], installed: ['libhidapi-hidraw.so.0'], unresolved: [], packages: { 'libhidapi-hidraw.so.0': 'libhidapi-hidraw0' } };
    }
  });
  assert.deepEqual(repaired, [{ executable: values.OPENOCD.replace(/\\/g, '/'), platform: 'linux' }]);
  assert.equal(result.errors.OPENOCD, undefined);
  assert.match(result.versions.OPENOCD, /Open On-Chip Debugger 0\.12\.0/);
});

test('Linux repair also wraps the C++ compiler when a clang launcher misses libtinfo5', async t => {
  if (process.platform === 'win32') { t.skip('Linux shared library failure fixture'); return; }
  const { root, values, file, suffix } = await fixture(t);
  const bin = path.join(root, 'andes', 'bin');
  await file('andes/bin/riscv32-elf-clang' + suffix, '#!/bin/sh\necho "clang: error while loading shared libraries: libtinfo.so.5: cannot open shared object file: No such file or directory" >&2\nexit 127\n');
  await file('andes/bin/riscv32-elf-clang++' + suffix, '#!/bin/sh\nexit 127\n');
  await fs.chmod(path.join(bin, 'riscv32-elf-clang' + suffix), 0o755);
  await fs.chmod(path.join(bin, 'riscv32-elf-clang++' + suffix), 0o755);
  const tools = {
    ['tools/bin/cmake' + suffix]: '#!/bin/sh\necho "cmake version 3.31.12"\n',
    ['tools/bin/ninja' + suffix]: '#!/bin/sh\necho "1.13.2"\n',
    ['tools/bin/python' + suffix]: '#!/bin/sh\necho "Python 3.12.3 / PyYAML 6.0.1"\n',
    ['tools/bin/openocd' + suffix]: '#!/bin/sh\necho "Open On-Chip Debugger 0.12.0"\n'
  };
  for (const [relative, content] of Object.entries(tools)) {
    await file(relative, content);
    await fs.chmod(path.join(root, relative), 0o755);
  }
  const repaired = [];
  const result = await validateEnvironment({ ...values, GNURISCV_TOOLCHAIN_PATH: path.join(root, 'andes'), HPM_SDK_TOOLCHAIN_VARIANT: 'nds-llvm' }, {
    workspaceRoot: root, environment: { PATH: '' }, execute: true, platform: 'linux',
    repairLibraries: async (executable, options) => {
      repaired.push({ executable, libraries: options.libraries, platform: options.platform });
      await fs.writeFile(executable, '#!/bin/sh\necho "clang version 17.0.6"\n');
      await fs.chmod(executable, 0o755);
      return { repaired: true, libraries: ['libtinfo.so.5'], installed: ['libtinfo.so.5'], unresolved: [], packages: {} };
    }
  });
  assert.equal(result.valid, true, JSON.stringify(result.errors));
  assert.equal(result.values.HPM_SDK_TOOLCHAIN_VARIANT, 'nds-llvm');
  assert.match(result.versions.GNURISCV_TOOLCHAIN_PATH, /clang version 17\.0\.6/);
  assert.deepEqual(repaired.map(item => ({ executable: item.executable, libraries: item.libraries, platform: item.platform })), [
    { executable: path.join(bin, 'riscv32-elf-clang' + suffix).replace(/\\/g, '/'), libraries: ['libtinfo.so.5'], platform: 'linux' },
    { executable: path.join(bin, 'riscv32-elf-clang++' + suffix).replace(/\\/g, '/'), libraries: ['libtinfo.so.5'], platform: 'linux' }
  ]);
});

test('Linux shared library errors that cannot be repaired keep an install hint', async t => {
  if (process.platform === 'win32') { t.skip('Linux shared library failure fixture'); return; }
  const { root, values } = await fixture(t);
  const script = '#!/bin/sh\necho "openocd: error while loading shared libraries: libhidapi-hidraw.so.0: cannot open shared object file: No such file or directory" >&2\nexit 127\n';
  await fs.writeFile(values.OPENOCD, script);
  await fs.chmod(values.OPENOCD, 0o755);
  const repair = async () => ({ repaired: false, libraries: ['libhidapi-hidraw.so.0'], installed: [], unresolved: ['libhidapi-hidraw.so.0'], packages: { 'libhidapi-hidraw.so.0': 'libhidapi-hidraw0' } });
  const linux = await validateEnvironment(values, { workspaceRoot: root, environment: { PATH: '' }, execute: true, platform: 'linux', repairLibraries: repair });
  assert.match(linux.errors.OPENOCD, /libhidapi-hidraw\.so\.0/);
  assert.match(linux.errors.OPENOCD, /sudo apt install libhidapi-hidraw0/);
  const other = await validateEnvironment(values, { workspaceRoot: root, environment: { PATH: '' }, execute: true, platform: 'darwin', repairLibraries: repair });
  assert.match(other.errors.OPENOCD, /libhidapi-hidraw\.so\.0/);
  assert.doesNotMatch(other.errors.OPENOCD, /sudo apt install/);
});

test('an explicitly selected toolchain variant is never overwritten by the compiler in the directory', async t => {
  const { root, values } = await fixture(t);
  const strict = await validateEnvironment({ ...values, HPM_SDK_TOOLCHAIN_VARIANT: 'zcc' }, { workspaceRoot: root, environment: { PATH: '' }, execute: false, strictVariant: true });
  assert.equal(strict.valid, false);
  assert.equal(strict.values.HPM_SDK_TOOLCHAIN_VARIANT, 'zcc');
  assert.equal(strict.toolchain.variant, '');
  assert.match(strict.errors.HPM_SDK_TOOLCHAIN_VARIANT, /ZCC/);
  assert.match(strict.errors.HPM_SDK_TOOLCHAIN_VARIANT, /GCC/);
  assert.match(strict.errors.HPM_SDK_TOOLCHAIN_VARIANT, /下载安装/);
  assert.match(strict.errors.HPM_SDK_TOOLCHAIN_VARIANT, /兆松科技/);

  const loose = await validateEnvironment({ ...values, HPM_SDK_TOOLCHAIN_VARIANT: 'zcc' }, { workspaceRoot: root, execute: false });
  assert.equal(loose.valid, true);
  assert.equal(loose.values.HPM_SDK_TOOLCHAIN_VARIANT, 'gcc');
});

test('strict variant errors prompt to download the requested toolchain', async t => {
  const { root, values } = await fixture(t);
  const andes = await validateEnvironment({ ...values, HPM_SDK_TOOLCHAIN_VARIANT: 'nds-gcc' }, { workspaceRoot: root, environment: { PATH: '' }, execute: false, strictVariant: true });
  assert.equal(andes.valid, false);
  assert.equal(andes.values.HPM_SDK_TOOLCHAIN_VARIANT, 'nds-gcc');
  assert.match(andes.errors.HPM_SDK_TOOLCHAIN_VARIANT, /Andes GCC/);
  assert.match(andes.errors.HPM_SDK_TOOLCHAIN_VARIANT, /下载安装/);
  const empty = await validateEnvironment({ ...values, GNURISCV_TOOLCHAIN_PATH: '', HPM_SDK_TOOLCHAIN_VARIANT: 'zcc' }, { workspaceRoot: root, environment: { PATH: '' }, execute: false, strictVariant: true });
  assert.equal(empty.valid, false);
  assert.equal(empty.values.HPM_SDK_TOOLCHAIN_VARIANT, 'zcc');
  assert.match(empty.errors.GNURISCV_TOOLCHAIN_PATH, /ZCC/);
  assert.match(empty.errors.GNURISCV_TOOLCHAIN_PATH, /下载安装/);
});

test('a strict variant still accepts a directory that contains the requested compiler', async t => {
  const { root, values, file, suffix } = await fixture(t);
  await file('zcc/bin/zcc' + suffix);
  const result = await validateEnvironment({ ...values, GNURISCV_TOOLCHAIN_PATH: path.join(root, 'zcc'), HPM_SDK_TOOLCHAIN_VARIANT: 'zcc' }, { workspaceRoot: root, execute: false, strictVariant: true });
  assert.equal(result.valid, true, JSON.stringify(result.errors));
  assert.equal(result.values.HPM_SDK_TOOLCHAIN_VARIANT, 'zcc');
  assert.equal(result.values.GNURISCV_TOOLCHAIN_PATH, path.join(root, 'zcc'));
});

test('environment plans use the project build directory when a project root is supplied', async t => {
  const { root, values } = await fixture(t);
  const projectRoot = path.join(root, 'my_app');
  const plan = createEnvironmentPlan(values, {}, { projectRoot });
  assert.equal(plan.buildDirectory, path.join(projectRoot, 'build').replace(/\\/g, '/'));
  assert.equal(createEnvironmentPlan(values, {}).buildDirectory, path.join(root, 'sdk', 'build').replace(/\\/g, '/'));
  assert.equal(plan.enableAutomaticKitScan, false);
  assert.equal(createEnvironmentPlan(values, {}).enableAutomaticKitScan, false);
});
