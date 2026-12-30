'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { findEnvironmentPackages, findSdkRoots, discoverEnvironment } = require('../src/environment-detection');
const { validateEnvironment } = require('../src/environment');

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'hpm-discovery-'));
  t.after(async () => { if (path.dirname(root) === os.tmpdir() && path.basename(root).startsWith('hpm-discovery-')) await fs.rm(root, { recursive: true, force: true }); });
  const suffix = process.platform === 'win32' ? '.exe' : '';
  async function file(relative) { const value = path.join(root, relative); await fs.mkdir(path.dirname(value), { recursive: true }); await fs.writeFile(value, 'test fixture'); return value; }
  async function bundle(name) {
    await file(`${name}/hpm_sdk/cmake/application.cmake`);
    await file(`${name}/toolchains/gcc/bin/riscv32-unknown-elf-gcc${suffix}`);
    for (const [directory, executable] of [['cmake/bin','cmake'],['ninja','ninja'],['python3','python3'],['openocd/bin','openocd']]) await file(`${name}/tools/${directory}/${executable}${suffix}`);
    return path.join(root, name);
  }
  return { root, file, bundle, suffix };
}
const cleanEnvironment = { PATH: '' };

test('bounded scanning discovers sdk_env prefixes and ignores unrelated tool folders', async t => {
  const { root, bundle, file } = await fixture(t);
  const base = await bundle('vendor/sdk_env_1.2');
  await file('unrelated/tools/cmake.exe');
  const result = await findEnvironmentPackages({ roots: [root], maxDepth: 3 });
  assert.deepEqual(result.packages, [base.replace(/\\/g, '/')]);
  assert.ok(result.scanned < 30);
});

test('a complete bundle fills all seven fields while retaining a separately maintained SDK', async t => {
  const { root, bundle, file } = await fixture(t);
  const base = await bundle('sdk_env_version');
  await file('source-sdk/cmake/application.cmake');
  const fallback = { HPM_SDK_BASE: path.join(root, 'source-sdk'), GNURISCV_TOOLCHAIN_PATH: 'missing', CMAKE: 'missing', NINJA: 'missing', PYTHON3: 'missing', OPENOCD: '', HPM_SDK_TOOLCHAIN_VARIANT: 'gcc' };
  const found = await discoverEnvironment({ fallback, workspaceRoot: root, environment: cleanEnvironment, packages: [base] });
  assert.deepEqual(found.errors, {});
  assert.equal(found.values.HPM_SDK_BASE, path.join(root, 'source-sdk').replace(/\\/g, '/'));
  assert.ok(found.values.CMAKE.includes('/sdk_env_version/tools/cmake/bin/'));
  assert.ok(found.values.PYTHON3.includes('/tools/python3/python3'));
  assert.ok(found.values.GNURISCV_TOOLCHAIN_PATH.endsWith('/toolchains/gcc'));
  const checked = await validateEnvironment(found.values, { workspaceRoot: root, environment: cleanEnvironment, execute: false });
  assert.equal(checked.valid, true, JSON.stringify(checked.errors));
});

test('valid explicit tool choices are retained; a missing bundle item falls back to PATH', async t => {
  const { root, bundle, file, suffix } = await fixture(t);
  const base = await bundle('sdk_env');
  const ownCmake = await file(`custom/cmake${suffix}`);
  const fallbackPython = await file(`fallback/python${suffix}`);
  await fs.unlink(path.join(base, 'tools/python3', 'python3' + suffix));
  const found = await discoverEnvironment({ fallback: { CMAKE: ownCmake }, pinned: { CMAKE: true }, packages: [base], workspaceRoot: root, environment: { PATH: path.dirname(fallbackPython) } });
  assert.equal(found.values.CMAKE, ownCmake.replace(/\\/g, '/'));
  assert.equal(found.values.PYTHON3, fallbackPython.replace(/\\/g, '/'));
});

test('multiple bundles require a choice; explicitly choosing one uses a coherent bundle', async t => {
  const { root, bundle } = await fixture(t);
  const bases = [await bundle('sdk_env_A'), await bundle('sdk_env_B')];
  const ambiguous = await discoverEnvironment({ packages: bases, workspaceRoot: root, environment: cleanEnvironment });
  assert.match(ambiguous.errors._global, /多个/);
  assert.equal(ambiguous.packageRoot, '');
  const chosen = await discoverEnvironment({ packages: bases, packageRoot: bases[1], workspaceRoot: root, environment: cleanEnvironment });
  assert.deepEqual(chosen.errors, {});
  assert.ok(chosen.values.CMAKE.includes('/sdk_env_B/'));
  assert.ok(chosen.values.OPENOCD.includes('/sdk_env_B/'));
});

test('multiple compatible toolchains are reported instead of selecting an arbitrary compiler', async t => {
  const { root, bundle, file, suffix } = await fixture(t);
  const base = await bundle('sdk_env');
  await file(`sdk_env/toolchains/gcc_second/bin/riscv32-unknown-elf-gcc${suffix}`);
  const found = await discoverEnvironment({ packages: [base], workspaceRoot: root, environment: cleanEnvironment });
  assert.match(found.errors.GNURISCV_TOOLCHAIN_PATH, /多个/);
  assert.equal(found.values.GNURISCV_TOOLCHAIN_PATH, '');
});

test('an incomplete bundle leaves missing tools visible as validation errors', async t => {
  const { root, bundle, suffix } = await fixture(t);
  const base = await bundle('sdk_env');
  await fs.unlink(path.join(base, 'tools/openocd/bin/openocd' + suffix));
  const found = await discoverEnvironment({ packages: [base], workspaceRoot: root, environment: cleanEnvironment });
  const checked = await validateEnvironment(found.values, { workspaceRoot: root, environment: cleanEnvironment, execute: false });
  assert.equal(checked.valid, false);
  assert.ok(checked.errors.OPENOCD);
});


test('automatic discovery retains an explicit ZCC directory despite a stale gcc variant', async t => {
  const { root, bundle, file, suffix } = await fixture(t);
  const base = await bundle('sdk_env');
  await file('external-zcc/bin/zcc' + suffix);
  const found = await discoverEnvironment({ packages: [base], workspaceRoot: root, environment: cleanEnvironment, pinned: { GNURISCV_TOOLCHAIN_PATH: true, HPM_SDK_TOOLCHAIN_VARIANT: true }, fallback: { GNURISCV_TOOLCHAIN_PATH: path.join(root, 'external-zcc'), HPM_SDK_TOOLCHAIN_VARIANT: 'gcc' } });
  assert.equal(found.values.GNURISCV_TOOLCHAIN_PATH, path.join(root, 'external-zcc').replace(/\\/g, '/'));
  assert.equal(found.values.HPM_SDK_TOOLCHAIN_VARIANT, 'zcc');
});

test('a bundle with only ZCC is discovered even if the previous environment used gcc', async t => {
  const { root, bundle, file, suffix } = await fixture(t);
  const base = await bundle('sdk_env');
  await fs.unlink(path.join(base, 'toolchains/gcc/bin/riscv32-unknown-elf-gcc' + suffix));
  await file('sdk_env/toolchains/zcc/bin/zcc' + suffix);
  const found = await discoverEnvironment({ packages: [base], workspaceRoot: root, environment: cleanEnvironment, pinned: { HPM_SDK_TOOLCHAIN_VARIANT: true }, fallback: { HPM_SDK_TOOLCHAIN_VARIANT: 'gcc' } });
  assert.equal(found.values.HPM_SDK_TOOLCHAIN_VARIANT, 'zcc');
  assert.ok(found.values.GNURISCV_TOOLCHAIN_PATH.endsWith('/toolchains/zcc'));
});


test('unmarked working Ninja and Python paths are replaced by the selected bundle', async t => {
  const { root, bundle, file, suffix } = await fixture(t);
  const base = await bundle('sdk_env');
  const ninja = await file('outside/ninja' + suffix);
  const python = await file('outside/python' + suffix);
  const found = await discoverEnvironment({ packages: [base], workspaceRoot: root, environment: cleanEnvironment, fallback: { NINJA: ninja, PYTHON3: python } });
  assert.ok(found.values.NINJA.includes('/sdk_env/tools/ninja/'));
  assert.ok(found.values.PYTHON3.includes('/sdk_env/tools/python3/'));
  assert.equal(found.sources.NINJA, 'package');
});

test('an invalid manual tool is not silently repaired using a bundle', async t => {
  const { root, bundle } = await fixture(t);
  const base = await bundle('sdk_env');
  const requested = path.join(root, 'missing', 'python.exe');
  const found = await discoverEnvironment({ packages: [base], workspaceRoot: root, environment: cleanEnvironment, pinned: { PYTHON3: true }, fallback: { PYTHON3: requested } });
  assert.equal(found.values.PYTHON3, requested);
  const checked = await validateEnvironment(found.values, { workspaceRoot: root, environment: cleanEnvironment, execute: false });
  assert.equal(checked.valid, false);
  assert.ok(checked.errors.PYTHON3);
});

test('choosing a package explicitly replaces valid manual tools and retains a separate SDK', async t => {
  const { root, bundle, file, suffix } = await fixture(t);
  const base = await bundle('sdk_env');
  await file('own-sdk/cmake/application.cmake');
  const ownNinja = await file('outside/ninja' + suffix);
  const found = await discoverEnvironment({ packages: [base], packageRoot: base, preferPackage: true, workspaceRoot: root, environment: cleanEnvironment, pinned: { NINJA: true, HPM_SDK_BASE: true }, fallback: { NINJA: ownNinja, HPM_SDK_BASE: path.join(root, 'own-sdk') } });
  assert.ok(found.values.NINJA.includes('/sdk_env/tools/ninja/'));
  assert.equal(found.values.HPM_SDK_BASE, path.join(root, 'own-sdk').replace(/\\/g, '/'));
});

test('an explicitly requested toolchain variant is not replaced by the only compiler in the package', async t => {
  const { root, bundle } = await fixture(t);
  const base = await bundle('sdk_env');
  const found = await discoverEnvironment({ fallback: { HPM_SDK_TOOLCHAIN_VARIANT: 'zcc' }, packages: [base], workspaceRoot: root, environment: cleanEnvironment, strictVariant: true });
  assert.equal(found.values.GNURISCV_TOOLCHAIN_PATH, '');
  assert.equal(found.values.HPM_SDK_TOOLCHAIN_VARIANT, 'zcc');
  assert.match(found.errors.HPM_SDK_TOOLCHAIN_VARIANT, /ZCC/);
  assert.match(found.errors.HPM_SDK_TOOLCHAIN_VARIANT, /下载安装/);
  const loose = await discoverEnvironment({ fallback: { HPM_SDK_TOOLCHAIN_VARIANT: 'zcc' }, packages: [base], workspaceRoot: root, environment: cleanEnvironment });
  assert.equal(loose.values.HPM_SDK_TOOLCHAIN_VARIANT, 'gcc');
});


test('all-disk discovery finds a standalone SDK, tools and toolchain outside sdk_env packages', async t => {
  const { root, file, suffix } = await fixture(t);
  await file('apps/vendor/hpm_sdk/cmake/application.cmake');
  await file(`tools-custom/cmake/bin/cmake${suffix}`);
  await file(`tools-custom/ninja/ninja${suffix}`);
  await file(`tools-custom/python3/bin/python3${suffix}`);
  await file(`tools-custom/openocd/local/bin/openocd${suffix}`);
  await file(`toolchains-custom/riscv-gcc/bin/riscv32-unknown-elf-gcc${suffix}`);
  // Exercise the disk-search fallback even when the Linux host has system tools installed.
  const found = await discoverEnvironment({ fallback: {}, workspaceRoot: root, environment: cleanEnvironment, roots: [root], systemToolCandidates: () => [] });
  assert.equal(found.values.HPM_SDK_BASE, path.join(root, 'apps/vendor/hpm_sdk').replace(/\\/g, '/'));
  assert.equal(found.values.GNURISCV_TOOLCHAIN_PATH, path.join(root, 'toolchains-custom/riscv-gcc').replace(/\\/g, '/'));
  assert.equal(found.values.HPM_SDK_TOOLCHAIN_VARIANT, 'gcc');
  assert.equal(found.values.CMAKE, path.join(root, `tools-custom/cmake/bin/cmake${suffix}`).replace(/\\/g, '/'));
  assert.equal(found.values.NINJA, path.join(root, `tools-custom/ninja/ninja${suffix}`).replace(/\\/g, '/'));
  assert.equal(found.values.OPENOCD, path.join(root, `tools-custom/openocd/local/bin/openocd${suffix}`).replace(/\\/g, '/'));
  assert.ok(found.values.PYTHON3);
  const checked = await validateEnvironment(found.values, { workspaceRoot: root, environment: cleanEnvironment, execute: false });
  assert.equal(checked.valid, true, JSON.stringify(checked.errors));
});

test('all-disk discovery prefers a real SDK over localized copies in the same search tree', async t => {
  const { root, file } = await fixture(t);
  await file('project/hpm_sdk_localized_for_hpm5100evk/cmake/application.cmake');
  await file('vendor/hpm_sdk/cmake/application.cmake');
  const roots = await findSdkRoots({ roots: [root] });
  assert.equal(roots.sdks[0], path.join(root, 'vendor/hpm_sdk').replace(/\\/g, '/'));
  assert.ok(roots.localized.includes(path.join(root, 'project/hpm_sdk_localized_for_hpm5100evk').replace(/\\/g, '/')));
  const found = await discoverEnvironment({ fallback: {}, workspaceRoot: root, environment: cleanEnvironment, roots: [root] });
  assert.equal(found.values.HPM_SDK_BASE, path.join(root, 'vendor/hpm_sdk').replace(/\\/g, '/'));
});

test('all-disk toolchain discovery does not classify an Andes alias directory as plain GCC', async t => {
  const { root, file, suffix } = await fixture(t);
  await file('sdk/cmake/application.cmake');
  await file(`andes/nds32le-elf/bin/riscv32-unknown-elf-gcc${suffix}`);
  await file(`andes/nds32le-elf/bin/riscv32-elf-gcc${suffix}`);
  await file(`andes/nds32le-elf/bin/riscv32-elf-clang${suffix}`);
  const found = await discoverEnvironment({ fallback: {}, workspaceRoot: root, environment: cleanEnvironment, roots: [root] });
  assert.equal(found.values.GNURISCV_TOOLCHAIN_PATH, path.join(root, 'andes/nds32le-elf').replace(/\\/g, '/'));
  assert.equal(found.values.HPM_SDK_TOOLCHAIN_VARIANT, 'nds-gcc');
});
