'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { findToolchainForVariant } = require('../src/toolchain-search');
const { validateEnvironment } = require('../src/environment');
const { discoverEnvironment } = require('../src/environment-detection');

const suffix = process.platform === 'win32' ? '.exe' : '';
const slash = value => value.replace(/\\/g, '/');

async function fixture(t, { zcc = true } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'hpm-search-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const file = async (relative, content = 'fixture') => {
    const name = path.join(root, relative);
    await fs.mkdir(path.dirname(name), { recursive: true });
    await fs.writeFile(name, content);
    return name;
  };
  await file('sdk/cmake/application.cmake');
  await file('toolchains/gcc/bin/riscv32-unknown-elf-gcc' + suffix);
  await file('toolchains/andes/bin/riscv32-elf-gcc' + suffix);
  await file('toolchains/andes/bin/riscv32-elf-clang' + suffix);
  await file('toolchains/andes/bin/riscv32-unknown-elf-gcc' + suffix);
  if (zcc) await file('toolchains/zcc/bin/zcc' + suffix);
  await file('tools/bin/cmake' + suffix);
  await file('tools/bin/ninja' + suffix);
  await file('tools/bin/python' + suffix);
  await file('tools/bin/openocd' + suffix);
  const values = {
    HPM_SDK_BASE: path.join(root, 'sdk'),
    GNURISCV_TOOLCHAIN_PATH: path.join(root, 'tools'),
    HPM_SDK_TOOLCHAIN_VARIANT: 'gcc',
    CMAKE: path.join(root, 'tools', 'bin', 'cmake' + suffix),
    NINJA: path.join(root, 'tools', 'bin', 'ninja' + suffix),
    PYTHON3: path.join(root, 'tools', 'bin', 'python' + suffix),
    OPENOCD: path.join(root, 'tools', 'bin', 'openocd' + suffix)
  };
  return { root, values, file };
}

test('switching toolchain variants automatically finds the matching installed compiler', async t => {
  const { root, values } = await fixture(t);
  const expected = { gcc: 'gcc', 'nds-gcc': 'andes', 'nds-llvm': 'andes', zcc: 'zcc' };
  for (const [variant, directory] of Object.entries(expected)) {
    const result = await validateEnvironment({ ...values, HPM_SDK_TOOLCHAIN_VARIANT: variant }, {
      workspaceRoot: root, environment: { PATH: '' }, execute: false, strictVariant: true
    });
    assert.equal(result.valid, true, `${variant}: ${JSON.stringify(result.errors)}`);
    assert.equal(result.values.HPM_SDK_TOOLCHAIN_VARIANT, variant);
    assert.equal(result.values.GNURISCV_TOOLCHAIN_PATH, slash(path.join(root, 'toolchains', directory)));
    assert.equal(result.toolchain.autoSelected, true, variant);
  }
});

test('PATH entries are searched before filesystem directories and Andes aliases are not GCC', async t => {
  const { root, values, file } = await fixture(t);
  await file('other-gcc/bin/riscv32-unknown-elf-gcc' + suffix);
  const environment = { PATH: [path.join(root, 'other-gcc', 'bin'), path.join(root, 'toolchains', 'andes', 'bin')].join(path.delimiter) };
  const result = await findToolchainForVariant('gcc', {
    values: { ...values, GNURISCV_TOOLCHAIN_PATH: path.join(root, 'toolchains', 'zcc') },
    workspaceRoot: root, environment
  });
  assert.equal(result.variant, 'gcc');
  assert.equal(result.root, path.join(root, 'other-gcc'));
  assert.equal(result.autoSelected, true);

  await fs.rm(path.join(root, 'toolchains', 'gcc'), { recursive: true, force: true });
  await fs.rm(path.join(root, 'other-gcc'), { recursive: true, force: true });
  assert.equal(await findToolchainForVariant('gcc', {
    values: { ...values, GNURISCV_TOOLCHAIN_PATH: path.join(root, 'tools') }, workspaceRoot: root, environment: { PATH: '' }
  }), null);
});

test('a missing variant keeps the selection and asks for installation when nothing is installed', async t => {
  const { root, values } = await fixture(t, { zcc: false });
  const result = await validateEnvironment({ ...values, GNURISCV_TOOLCHAIN_PATH: path.join(root, 'toolchains', 'gcc'), HPM_SDK_TOOLCHAIN_VARIANT: 'zcc' }, {
    workspaceRoot: root, environment: { PATH: '' }, execute: false, strictVariant: true
  });
  assert.equal(result.valid, false);
  assert.equal(result.values.HPM_SDK_TOOLCHAIN_VARIANT, 'zcc');
  assert.match(result.errors.HPM_SDK_TOOLCHAIN_VARIANT, /ZCC/);
  assert.match(result.errors.HPM_SDK_TOOLCHAIN_VARIANT, /下载安装/);
});

test('discovery also substitutes an installed toolchain for the requested strict variant', async t => {
  const { root, values } = await fixture(t);
  const found = await discoverEnvironment({
    fallback: { ...values, GNURISCV_TOOLCHAIN_PATH: path.join(root, 'toolchains', 'zcc'), HPM_SDK_TOOLCHAIN_VARIANT: 'gcc' },
    workspaceRoot: root, environment: { PATH: '' }, packages: [], strictVariant: true
  });
  assert.equal(found.values.HPM_SDK_TOOLCHAIN_VARIANT, 'gcc');
  assert.equal(found.values.GNURISCV_TOOLCHAIN_PATH, slash(path.join(root, 'toolchains', 'gcc')));
  assert.equal(found.errors.HPM_SDK_TOOLCHAIN_VARIANT, undefined);
});

test('Windows toolchain switching matches installed .exe compilers for every variant', async t => {
  if (process.platform !== 'win32') { t.skip('Windows filesystem layout fixture'); return; }
  const { root, values } = await fixture(t);
  const expectations = { gcc: 'gcc', 'nds-gcc': 'andes', 'nds-llvm': 'andes', zcc: 'zcc' };
  for (const [variant, directory] of Object.entries(expectations)) {
    const found = await findToolchainForVariant(variant, {
      values: { ...values, GNURISCV_TOOLCHAIN_PATH: path.join(root, 'tools') },
      workspaceRoot: root, environment: { PATH: '' }
    });
    assert.ok(found, `no match for ${variant}`);
    assert.equal(found.variant, variant);
    assert.equal(found.root, path.join(root, 'toolchains', directory));
    assert.equal(found.autoSelected, true);
  }
});
