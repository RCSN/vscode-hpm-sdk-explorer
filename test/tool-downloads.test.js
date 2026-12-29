'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { artifactFor, availability, guideFor, locateInstalled, installComponent, validateDestination, defaultDestination, defaultInstallRoot, platformKey, resolveZccInstaller, findInstalledZcc, ZCC_CATALOG } = require('../src/tool-downloads');
const { buildTarGz } = require('./archive-fixtures');
const linuxDeps = require('../src/linux-deps');

const suffix = process.platform === 'win32' ? '.exe' : '';

async function workspace(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'hpm-tools-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return root;
}

test('the download catalog covers the supported desktop platforms per component', () => {
  assert.equal(platformKey('linux', 'x64'), 'linux-x64');
  for (const field of ['GNURISCV_TOOLCHAIN_PATH', 'CMAKE', 'NINJA', 'OPENOCD']) {
    for (const [platform, arch] of [['win32', 'x64'], ['linux', 'x64'], ['darwin', 'x64']]) {
      const artifact = artifactFor(field, platform, arch);
      assert.ok(artifact, `${field} on ${platform}-${arch}`);
      assert.match(artifact.url, /^https:\/\/github\.com\//);
      assert.ok(['zip', 'tar.gz'].includes(artifact.archive));
    }
  }
  assert.ok(artifactFor('CMAKE', 'linux', 'arm64'));
  assert.ok(artifactFor('NINJA', 'linux', 'arm64'));
  assert.ok(artifactFor('OPENOCD', 'darwin', 'arm64'));
  assert.equal(artifactFor('GNURISCV_TOOLCHAIN_PATH', 'linux', 'arm64'), null);
  assert.equal(artifactFor('PYTHON3', 'linux', 'x64'), null);
});

test('install suggestions use the home directory and validation asks for an empty or new directory', async t => {
  const root = await workspace(t);
  assert.equal(defaultDestination('CMAKE'), path.join(defaultInstallRoot(), 'cmake'));
  assert.match(await validateDestination(''), /请输入安装目录/);
  assert.match(await validateDestination('relative/path'), /绝对路径/);
  assert.equal(await validateDestination(path.join(root, 'new-folder')), '');
  await fs.writeFile(path.join(root, 'file'), 'x');
  assert.match(await validateDestination(path.join(root, 'file')), /不是文件夹/);
  await fs.mkdir(path.join(root, 'full'));
  await fs.writeFile(path.join(root, 'full', 'leftover'), 'x');
  assert.match(await validateDestination(path.join(root, 'full')), /必须为空/);
  await fs.rm(path.join(root, 'full', 'leftover'));
  assert.equal(await validateDestination(path.join(root, 'full')), '');
});

test('locating installed tools tolerates nested archive roots and restores executable bits', async t => {
  const root = await workspace(t);
  const toolchainRoot = path.join(root, 'toolchain', 'rv32imac-toolchain');
  await fs.mkdir(path.join(toolchainRoot, 'bin'), { recursive: true });
  await fs.writeFile(path.join(toolchainRoot, 'bin', `riscv32-unknown-elf-gcc${suffix}`), 'gcc');
  await fs.writeFile(path.join(toolchainRoot, 'bin', `riscv32-unknown-elf-as${suffix}`), 'as');
  await fs.chmod(path.join(toolchainRoot, 'bin', `riscv32-unknown-elf-gcc${suffix}`), 0o644);
  const toolchain = await locateInstalled('GNURISCV_TOOLCHAIN_PATH', path.join(root, 'toolchain'), { platform: process.platform });
  assert.equal(toolchain.variant, 'gcc');
  assert.equal(toolchain.value, toolchainRoot.replace(/\\/g, '/'));
  if (process.platform !== 'win32') assert.ok((await fs.stat(path.join(toolchainRoot, 'bin', `riscv32-unknown-elf-gcc${suffix}`))).mode & 0o111);

  await fs.mkdir(path.join(root, 'cmake', 'cmake-3.31.12-linux-x86_64', 'bin'), { recursive: true });
  await fs.writeFile(path.join(root, 'cmake', 'cmake-3.31.12-linux-x86_64', 'bin', `cmake${suffix}`), 'cmake');
  assert.equal((await locateInstalled('CMAKE', path.join(root, 'cmake'), { platform: process.platform })).value, path.join(root, 'cmake', 'cmake-3.31.12-linux-x86_64', 'bin', `cmake${suffix}`).replace(/\\/g, '/'));

  await fs.mkdir(path.join(root, 'ninja'), { recursive: true });
  await fs.writeFile(path.join(root, 'ninja', `ninja${suffix}`), 'ninja');
  assert.equal((await locateInstalled('NINJA', path.join(root, 'ninja'), { platform: process.platform })).value, path.join(root, 'ninja', `ninja${suffix}`).replace(/\\/g, '/'));

  await fs.mkdir(path.join(root, 'openocd', 'openocd'), { recursive: true });
  await fs.writeFile(path.join(root, 'openocd', 'openocd', `openocd${suffix}`), 'openocd');
  assert.equal((await locateInstalled('OPENOCD', path.join(root, 'openocd'), { platform: process.platform })).value, path.join(root, 'openocd', 'openocd', `openocd${suffix}`).replace(/\\/g, '/'));

  await fs.mkdir(path.join(root, 'empty'), { recursive: true });
  assert.equal(await locateInstalled('CMAKE', path.join(root, 'empty'), { platform: process.platform }), null);
});

test('installing a tool downloads, extracts, flattens and locates it in the chosen directory', async t => {
  const root = await workspace(t);
  const destination = path.join(root, 'my-tools', 'gcc');
  const archive = buildTarGz([
    { name: 'rv32imac-toolchain/', type: '5', mode: 0o755 },
    { name: 'rv32imac-toolchain/bin/riscv32-unknown-elf-gcc', mode: 0o755, data: 'compiler fixture' }
  ]);
  const seen = [];
  const progress = [];
  const result = await installComponent('GNURISCV_TOOLCHAIN_PATH', destination, {
    platform: 'linux', arch: 'x64',
    download: async (url, file, options) => {
      seen.push(url);
      await fs.writeFile(file, archive);
      options.onProgress?.({ received: archive.length, total: archive.length });
    },
    onProgress: event => progress.push(event.phase)
  });
  assert.match(seen[0], /riscv-gnu-toolchain\/releases\/download\/.+\/rv32imac_zicsr_zifencei_multilib_b_ext-linux\.tar\.gz$/);
  assert.equal(result.variant, 'gcc');
  assert.equal(result.value, destination.replace(/\\/g, '/'));
  assert.equal(await fs.readFile(path.join(destination, 'bin', 'riscv32-unknown-elf-gcc'), 'utf8'), 'compiler fixture');
  assert.ok(progress.includes('download'));
  assert.ok(progress.includes('extract'));
});

test('a failed installation removes the half-populated directory and reports the cause', async t => {
  const root = await workspace(t);
  const destination = path.join(root, 'failed');
  await assert.rejects(installComponent('NINJA', destination, {
    platform: 'linux', arch: 'x64',
    download: async () => { throw new Error('network down'); }
  }), /network down/);
  await assert.rejects(fs.access(destination));

  await fs.mkdir(destination, { recursive: true });
  await fs.writeFile(path.join(destination, 'keep.txt'), 'existing');
  await assert.rejects(installComponent('NINJA', destination, { platform: 'linux', arch: 'x64', download: async () => {} }), /必须为空/);
  assert.equal(await fs.readFile(path.join(destination, 'keep.txt'), 'utf8'), 'existing');
});

test('toolchain downloads follow HPM_SDK_TOOLCHAIN_VARIANT and include Andes for Windows and Linux', () => {
  const gcc = artifactFor('GNURISCV_TOOLCHAIN_PATH', 'linux', 'x64', 'gcc');
  assert.match(gcc.url, /hpmicro\/riscv-gnu-toolchain\/.+\/rv32imac.*-linux\.tar\.gz$/);
  assert.equal(gcc.directory, 'riscv-gnu-toolchain');

  for (const variant of ['nds-gcc', 'nds-llvm']) {
    const linux = artifactFor('GNURISCV_TOOLCHAIN_PATH', 'linux', 'x64', variant);
    assert.match(linux.url, /andestech\/Andes-Development-Kit\/releases\/download\/.+\/nds32le-elf-newlib-v5\.txz$/);
    assert.equal(linux.archive, 'tar.xz');
    assert.equal(linux.directory, 'andes-toolchain');
    const windows = artifactFor('GNURISCV_TOOLCHAIN_PATH', 'win32', 'x64', variant);
    assert.match(windows.url, /ast-v5_4_1-release-windows\/nds32le-elf-newlib-v5\.txz$/);
    assert.equal(artifactFor('GNURISCV_TOOLCHAIN_PATH', 'darwin', 'arm64', variant), null);
  }
  const zccLinux = artifactFor('GNURISCV_TOOLCHAIN_PATH', 'linux', 'x64', 'zcc');
  assert.equal(zccLinux.installer, 'terapines');
  assert.equal(zccLinux.directory, 'zcc');
  assert.equal(zccLinux.archive, 'installer');
  const zccWindows = artifactFor('GNURISCV_TOOLCHAIN_PATH', 'win32', 'x64', 'zcc');
  assert.equal(zccWindows.installer, 'terapines');
  assert.equal(artifactFor('GNURISCV_TOOLCHAIN_PATH', 'darwin', 'arm64', 'zcc'), null);
  assert.equal(artifactFor('GNURISCV_TOOLCHAIN_PATH', 'linux', 'arm64', 'zcc'), null);
  assert.equal(defaultDestination('GNURISCV_TOOLCHAIN_PATH', 'zcc'), path.join(defaultInstallRoot(), 'zcc'));
  assert.equal(defaultDestination('GNURISCV_TOOLCHAIN_PATH', 'nds-gcc'), path.join(defaultInstallRoot(), 'andes-toolchain'));
  assert.equal(defaultDestination('GNURISCV_TOOLCHAIN_PATH', 'gcc'), path.join(defaultInstallRoot(), 'riscv-gnu-toolchain'));
  const downloads = availability('linux', 'x64');
  assert.deepEqual(downloads.GNURISCV_TOOLCHAIN_PATH.variants, ['gcc', 'nds-gcc', 'nds-llvm', 'zcc']);
  assert.equal(downloads.PYTHON3, undefined);
});

test('unavailable toolchain variants return a vendor guide instead of an arbitrary package', () => {
  assert.equal(guideFor('GNURISCV_TOOLCHAIN_PATH', 'zcc', 'linux', 'x64'), null);
  const zcc = guideFor('GNURISCV_TOOLCHAIN_PATH', 'zcc', 'darwin', 'arm64');
  assert.match(zcc.url, /terapines\.com/);
  assert.match(zcc.message, /兆松科技/);
  assert.match(zcc.message, /darwin-arm64/);
  assert.equal(guideFor('GNURISCV_TOOLCHAIN_PATH', 'gcc', 'linux', 'x64'), null);
  assert.equal(guideFor('GNURISCV_TOOLCHAIN_PATH', 'nds-gcc', 'linux', 'x64'), null);
  const macAndes = guideFor('GNURISCV_TOOLCHAIN_PATH', 'nds-gcc', 'darwin', 'arm64');
  assert.match(macAndes.url, /andestech\/Andes-Development-Kit\/releases/);
  assert.match(macAndes.message, /darwin-arm64/);
  assert.equal(guideFor('CMAKE', 'zcc', 'linux', 'x64'), null);
});

test('locating the Andes toolchain honors the requested variant when both compilers exist', async t => {
  const root = await workspace(t);
  await fs.mkdir(path.join(root, 'bin'), { recursive: true });
  await fs.writeFile(path.join(root, 'bin', 'riscv32-elf-gcc' + suffix), 'gcc');
  await fs.writeFile(path.join(root, 'bin', 'riscv32-elf-clang' + suffix), 'clang');
  const llvm = await locateInstalled('GNURISCV_TOOLCHAIN_PATH', root, { platform: process.platform, preferred: 'nds-llvm' });
  assert.equal(llvm.variant, 'nds-llvm');
  assert.equal(llvm.value, root.replace(/\\/g, '/'));
  const gcc = await locateInstalled('GNURISCV_TOOLCHAIN_PATH', root, { platform: process.platform, preferred: 'nds-gcc' });
  assert.equal(gcc.variant, 'nds-gcc');
  const fallback = await locateInstalled('GNURISCV_TOOLCHAIN_PATH', root, { platform: process.platform, preferred: 'gcc' });
  assert.equal(fallback.variant, 'nds-gcc');
});

test('installing the Andes toolchain selects the release for the variant and reports the detected variant', async t => {
  const root = await workspace(t);
  const destination = path.join(root, 'andes');
  const urls = [];
  const result = await installComponent('GNURISCV_TOOLCHAIN_PATH', destination, {
    platform: 'linux', arch: 'x64', variant: 'nds-llvm',
    download: async (url, file) => { urls.push(url); await fs.writeFile(file, ''); },
    extract: async (_archive, target) => {
      await fs.mkdir(path.join(target, 'bin'), { recursive: true });
      await fs.writeFile(path.join(target, 'bin', 'riscv32-elf-gcc'), 'gcc');
      await fs.writeFile(path.join(target, 'bin', 'riscv32-elf-clang'), 'clang');
    }
  });
  assert.match(urls[0], /ast-v5_4_1-release-linux\/nds32le-elf-newlib-v5\.txz$/);
  assert.equal(result.variant, 'nds-llvm');
  assert.equal(result.artifact.directory, 'andes-toolchain');
  assert.equal(result.value, destination.replace(/\\/g, '/'));
});

test('installing ZCC on an unsupported platform fails with platform information', async t => {
  const root = await workspace(t);
  await assert.rejects(installComponent('GNURISCV_TOOLCHAIN_PATH', path.join(root, 'zcc'), {
    platform: 'darwin', arch: 'arm64', variant: 'zcc'
  }), /ZCC/);
});

test('resolving the ZCC installer picks the newest installer for the current OS from the Terapines API', async () => {
  const catalog = {
    versions: [
      { version: '4.1.9', platform: 'Linux', tarballName: 'ZCC-Installer-4.1.9-Linux', tarballSize: 100, tarballMD5: 'a', released_at: 100 },
      { version: '5.0.2', platform: 'Linux', tarballName: 'ZCC-Installer-5.0.2-Linux', tarballSize: 547096780, tarballMD5: 'ffbf9b37b160e36f4692e96931fe5d87', released_at: 300 },
      { version: '5.0.2', platform: 'Windows', tarballName: 'ZCC-Installer-5.0.2-Windows.exe', tarballSize: 599003715, tarballMD5: 'b', released_at: 300 },
      { version: '9.9.9', platform: 'Linux', tarballName: 'restricted', is_restricted: true, released_at: 999 }
    ]
  };
  const urls = [];
  const linux = await resolveZccInstaller({ platform: 'linux', arch: 'x64', fetchCatalog: async url => { urls.push(url); return catalog; } });
  assert.equal(urls[0], ZCC_CATALOG);
  assert.equal(linux.version, '5.0.2');
  assert.equal(linux.filename, 'ZCC-Installer-5.0.2-Linux');
  assert.equal(linux.url, `${ZCC_CATALOG}/versions/5.0.2/archives/ZCC-Installer-5.0.2-Linux`);
  assert.equal(linux.size, 547096780);
  const windows = await resolveZccInstaller({ platform: 'win32', arch: 'x64', fetchCatalog: async () => catalog });
  assert.equal(windows.filename, 'ZCC-Installer-5.0.2-Windows.exe');
  assert.match(windows.url, /ZCC-Installer-5\.0\.2-Windows\.exe$/);
  await assert.rejects(resolveZccInstaller({ platform: 'darwin', arch: 'arm64', fetchCatalog: async () => catalog }), /ZCC/);
  await assert.rejects(resolveZccInstaller({ platform: 'linux', arch: 'x64', fetchCatalog: async () => { throw new Error('offline'); } }), /offline/);
});

test('installing ZCC downloads the OS installer, runs it unattended in the chosen directory and reports progress', async t => {
  const root = await workspace(t);
  const destination = path.join(root, 'tools', 'zcc');
  const downloads = [];
  const runs = [];
  const progress = [];
  const result = await installComponent('GNURISCV_TOOLCHAIN_PATH', destination, {
    platform: 'linux', arch: 'x64', variant: 'zcc',
    resolveInstaller: async () => ({
      version: '5.0.2', platform: 'Linux', filename: 'ZCC-Installer-5.0.2-Linux',
      url: 'https://www.terapines.com/api/products/ZCC_Installer/versions/5.0.2/archives/ZCC-Installer-5.0.2-Linux',
      size: 100, md5: 'd41d8cd98f00b204e9800998ecf8427e'
    }),
    download: async (url, file, options) => {
      downloads.push({ url, file });
      await fs.writeFile(file, '');
      options.onProgress?.({ received: 100, total: 100 });
    },
    runInstaller: async (file, args, options) => {
      runs.push({ file, args });
      const target = args[args.indexOf('--install-path') + 1];
      await fs.mkdir(path.join(target, 'bin'), { recursive: true });
      await fs.writeFile(path.join(target, 'bin', 'zcc'), '#!/bin/sh\n');
      options.onOutput?.('Installing ZCC 5.0.2: 50%\n');
      options.onOutput?.('Installing ZCC 5.0.2: 100%\n');
      return { stdout: 'Installing ZCC 5.0.2: done', stderr: '' };
    },
    onProgress: event => progress.push(event)
  });
  assert.equal(downloads.length, 1);
  assert.match(downloads[0].url, /ZCC-Installer-5\.0\.2-Linux$/);
  assert.equal(runs.length, 1);
  assert.deepEqual(runs[0].args, ['install', '--install-path', destination, '--pm-install-path', path.join(path.dirname(destination), 'terapines'), '--no-env', '--skip-pm-update', '-y']);
  assert.equal(result.variant, 'zcc');
  assert.equal(result.value, destination.replace(/\\/g, '/'));
  assert.equal(result.artifact.version, '5.0.2');
  assert.ok(progress.some(event => event.phase === 'install' && event.percent === 50));
  assert.ok(progress.some(event => event.phase === 'install' && event.percent === 100));
  await assert.rejects(fs.access(downloads[0].file), 'installer temp file is removed');
});

test('a ZCC installer reporting an existing installation reuses that toolchain root', async t => {
  const root = await workspace(t);
  const existing = path.join(root, 'existing-zcc');
  await fs.mkdir(path.join(existing, 'bin'), { recursive: true });
  await fs.writeFile(path.join(existing, 'bin', 'zcc'), '#!/bin/sh\n');
  const result = await installComponent('GNURISCV_TOOLCHAIN_PATH', path.join(root, 'new-zcc'), {
    platform: 'linux', arch: 'x64', variant: 'zcc',
    resolveInstaller: async () => ({ version: '5.0.2', platform: 'Linux', filename: 'ZCC-Installer-5.0.2-Linux', url: 'https://example.test/ZCC-Installer-5.0.2-Linux', size: 0, md5: '' }),
    download: async (_url, file) => { await fs.writeFile(file, ''); },
    runInstaller: async () => ({ stdout: `Product ZCC version 5.0.2 is already installed at ${existing}`, stderr: '' })
  });
  assert.equal(result.variant, 'zcc');
  assert.equal(result.value, existing.replace(/\\/g, '/'));
});

test('a failed ZCC installation removes the partial destination and reports the cause', async t => {
  const root = await workspace(t);
  const destination = path.join(root, 'failed-zcc');
  const options = {
    platform: 'linux', arch: 'x64', variant: 'zcc',
    resolveInstaller: async () => ({ version: '5.0.2', platform: 'Linux', filename: 'ZCC-Installer-5.0.2-Linux', url: 'https://example.test/ZCC-Installer-5.0.2-Linux', size: 0, md5: '' }),
    download: async (_url, file) => { await fs.writeFile(file, ''); },
    runInstaller: async () => { await fs.mkdir(destination, { recursive: true }); await fs.writeFile(path.join(destination, 'partial'), 'x'); throw new Error('installer failed'); }
  };
  await assert.rejects(installComponent('GNURISCV_TOOLCHAIN_PATH', destination, options), /installer failed/);
  await assert.rejects(fs.access(destination));
  await assert.rejects(fs.access(path.join(path.dirname(destination), 'terapines')));
  await assert.rejects(installComponent('GNURISCV_TOOLCHAIN_PATH', destination, {
    ...options,
    resolveInstaller: async () => ({ version: '5.0.2', platform: 'Linux', filename: 'ZCC-Installer-5.0.2-Linux', url: 'https://example.test/ZCC-Installer-5.0.2-Linux', size: 0, md5: 'deadbeef' }),
    runInstaller: async () => ({ stdout: '', stderr: '' })
  }), /MD5/);
});

test('finding an existing ZCC installation reads the Terapines installer state', async t => {
  const root = await workspace(t);
  const zccRoot = path.join(root, 'installed', 'zcc');
  await fs.mkdir(path.join(zccRoot, 'bin'), { recursive: true });
  await fs.writeFile(path.join(zccRoot, 'bin', 'zcc'), '#!/bin/sh\n');
  const home = path.join(root, 'home');
  const stateFile = path.join(home, '.local', 'share', 'terapines', 'product-manager-next', 'installations.json');
  await fs.mkdir(path.dirname(stateFile), { recursive: true });
  await fs.writeFile(stateFile, JSON.stringify({ toolchains: [{ name: 'ZCC', version: '5.0.2', installPath: zccRoot, releasedAt: 1 }] }));
  const found = await findInstalledZcc({ platform: 'linux', arch: 'x64', env: {}, home, triplet: 'riscv32-unknown-elf' });
  assert.equal(found.variant, 'zcc');
  assert.equal(found.value, zccRoot.replace(/\\/g, '/'));
  assert.equal(await findInstalledZcc({ platform: 'linux', arch: 'x64', env: { XDG_DATA_HOME: path.join(root, 'empty') }, home, triplet: 'riscv32-unknown-elf' }), null);
});

test('installing a Linux executable also repairs missing shared libraries', async t => {
  const root = await workspace(t);
  const destination = path.join(root, 'openocd');
  const original = linuxDeps.repairSharedLibraries;
  const calls = [];
  linuxDeps.repairSharedLibraries = async (binary, options) => {
    calls.push({ binary, platform: options.platform });
    return { repaired: true, libraries: ['libhidapi-hidraw.so.0'], installed: ['libhidapi-hidraw.so.0'], unresolved: [], packages: {} };
  };
  try {
    const result = await installComponent('OPENOCD', destination, {
      platform: 'linux', arch: 'x64',
      download: async (_url, file) => { await fs.mkdir(path.dirname(file), { recursive: true }); await fs.writeFile(file, ''); },
      extract: async (_archive, target) => {
        await fs.mkdir(path.join(target, 'local', 'bin'), { recursive: true });
        await fs.writeFile(path.join(target, 'local', 'bin', 'openocd'), 'binary');
      }
    });
    assert.deepEqual(calls, [{ binary: path.join(destination, 'local', 'bin', 'openocd').replace(/\\/g, '/'), platform: 'linux' }]);
    assert.equal(result.libraries.repaired, true);
  } finally { linuxDeps.repairSharedLibraries = original; }
});

test('Windows ZCC resolves to the Windows installer and installs into bin/zcc.exe', async t => {
  const root = await workspace(t);
  const destination = path.join(root, 'tools', 'zcc');
  const calls = [];
  const result = await installComponent('GNURISCV_TOOLCHAIN_PATH', destination, {
    platform: 'win32', arch: 'x64', variant: 'zcc',
    resolveInstaller: async ({ platform, arch }) => {
      calls.push(['resolve', platform, arch]);
      return {
        version: '5.0.2', platform: 'Windows', filename: 'ZCC-Installer-5.0.2-Windows.exe',
        url: 'https://www.terapines.com/api/products/ZCC_Installer/versions/5.0.2/archives/ZCC-Installer-5.0.2-Windows.exe',
        size: 599003715, md5: 'd41d8cd98f00b204e9800998ecf8427e'
      };
    },
    download: async (url, file) => {
      calls.push(['download', path.basename(file), url]);
      await fs.writeFile(file, '');
    },
    runInstaller: async (file, args, options) => {
      calls.push(['run', path.basename(file), args]);
      const target = args[args.indexOf('--install-path') + 1];
      await fs.mkdir(path.join(target, 'bin'), { recursive: true });
      await fs.writeFile(path.join(target, 'bin', 'zcc.exe'), 'MZ');
      await fs.writeFile(path.join(target, 'bin', 'z++.exe'), 'MZ');
      options.onOutput?.('Installing ZCC 5.0.2: 100%\r\n');
      return { stdout: 'Installing ZCC 5.0.2: done', stderr: '' };
    }
  });
  assert.deepEqual(calls[0], ['resolve', 'win32', 'x64']);
  assert.deepEqual(calls[1], ['download', 'ZCC-Installer-5.0.2-Windows.exe', 'https://www.terapines.com/api/products/ZCC_Installer/versions/5.0.2/archives/ZCC-Installer-5.0.2-Windows.exe']);
  assert.deepEqual(calls[2], ['run', 'ZCC-Installer-5.0.2-Windows.exe', [
    'install', '--install-path', destination,
    '--pm-install-path', path.join(path.dirname(destination), 'terapines'),
    '--no-env', '--skip-pm-update', '-y'
  ]]);
  assert.equal(result.value, destination.replace(/\\/g, '/'));
  assert.equal(result.variant, 'zcc');
  assert.equal(result.artifact.filename, 'ZCC-Installer-5.0.2-Windows.exe');
});

test('Windows ZCC installations are discovered from LOCALAPPDATA state and located by .exe compiler', async t => {
  const root = await workspace(t);
  const zccRoot = path.join(root, 'installed', 'zcc');
  await fs.mkdir(path.join(zccRoot, 'bin'), { recursive: true });
  await fs.writeFile(path.join(zccRoot, 'bin', 'zcc.exe'), 'MZ');
  const localAppData = path.join(root, 'AppData', 'Local');
  const stateFile = path.join(localAppData, 'terapines', 'product-manager-next', 'installations.json');
  await fs.mkdir(path.dirname(stateFile), { recursive: true });
  await fs.writeFile(stateFile, JSON.stringify({ toolchains: [{ name: 'ZCC', version: '5.0.2', installPath: zccRoot, releasedAt: 1 }] }));
  const found = await findInstalledZcc({ platform: 'win32', arch: 'x64', env: { LOCALAPPDATA: localAppData }, home: path.join(root, 'home'), triplet: 'riscv32-unknown-elf' });
  assert.equal(found.variant, 'zcc');
  assert.equal(found.value, zccRoot.replace(/\\/g, '/'));
  assert.equal(await findInstalledZcc({ platform: 'win32', arch: 'arm64', env: { LOCALAPPDATA: localAppData }, home: path.join(root, 'home') }), null);
});

test('Windows toolchain locator recognizes Andes .exe compilers for both variants', async t => {
  const root = await workspace(t);
  const bin = path.join(root, 'andes', 'nds32le-elf-newlib-v5', 'bin');
  await fs.mkdir(bin, { recursive: true });
  for (const name of ['riscv32-elf-gcc.exe', 'riscv32-elf-clang.exe', 'riscv32-elf-clang++.exe', 'riscv32-unknown-elf-gcc.exe']) await fs.writeFile(path.join(bin, name), 'MZ');
  const gcc = await locateInstalled('GNURISCV_TOOLCHAIN_PATH', path.join(root, 'andes'), { platform: 'win32', preferred: 'nds-gcc' });
  assert.equal(gcc.variant, 'nds-gcc');
  assert.equal(gcc.value, path.join(root, 'andes', 'nds32le-elf-newlib-v5').replace(/\\/g, '/'));
  const llvm = await locateInstalled('GNURISCV_TOOLCHAIN_PATH', path.join(root, 'andes'), { platform: 'win32', preferred: 'nds-llvm' });
  assert.equal(llvm.variant, 'nds-llvm');
});
