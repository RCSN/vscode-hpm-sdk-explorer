'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { parseMissingLibraries, parseLoadingError, libraryDir, repairSharedLibraries } = require('../src/linux-deps');

async function workspace(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'hpm-linux-deps-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return root;
}

test('ldd output parsing collects missing SONAMEs and ignores resolved entries', () => {
  const output = [
    '\tlinux-vdso.so.1 (0x00007ffc1c1c1000)',
    '\tlibftdi1.so.2 => /lib/x86_64-linux-gnu/libftdi1.so.2 (0x00007f0000000000)',
    '\tlibhidapi-hidraw.so.0 => not found',
    '\tlibusb-1.0.so.0 => /lib/x86_64-linux-gnu/libusb-1.0.so.0 (0x00007f0000000000)',
    '\tlibcap.so.2 => not found'
  ].join('\n');
  assert.deepEqual(parseMissingLibraries(output), ['libhidapi-hidraw.so.0', 'libcap.so.2']);
  assert.deepEqual(parseMissingLibraries('not a dynamic executable'), []);
  assert.deepEqual(parseMissingLibraries(''), []);
  assert.deepEqual(parseLoadingError('openocd: error while loading shared libraries: libhidapi-hidraw.so.0: cannot open shared object file'), ['libhidapi-hidraw.so.0']);
  assert.deepEqual(parseLoadingError('Permission denied'), []);
});

test('library directories follow the bin prefix layout', () => {
  assert.equal(libraryDir('/opt/tools/openocd/local/bin/openocd'), '/opt/tools/openocd/local/lib');
  assert.equal(libraryDir('/opt/tools/bin/cmake'), '/opt/tools/lib');
  assert.equal(libraryDir('/opt/tools/cmake'), '/opt/tools/lib');
});

function fakeTools(root, { missing = ['libhidapi-hidraw.so.0'], apt = true } = {}) {
  const libDir = path.join(root, 'local', 'lib');
  const downloads = [];
  const commands = [];
  async function execute(command, args, options = {}) {
    commands.push({ command, args });
    if (command === 'ldd') {
      const env = options.env || {};
      const provided = String(env.LD_LIBRARY_PATH || '').split(path.delimiter).includes(libDir);
      if (provided) return '\tlibc.so.6 => /lib/x86_64-linux-gnu/libc.so.6 (0x00007f0000000000)\n';
      return missing.map(name => `\t${name} => not found`).join('\n') + '\n\tlibc.so.6 => /lib/x86_64-linux-gnu/libc.so.6 (0x00007f0000000000)\n';
    }
    if (command === 'apt-get') {
      if (!apt) throw new Error("E: Unable to locate package libhidapi-hidraw0");
      return "'http://archive.ubuntu.com/ubuntu/pool/universe/h/hidapi/libhidapi-hidraw0_0.14.0-1build1_amd64.deb' libhidapi-hidraw0_0.14.0-1build1_amd64.deb 13220 SHA512:0a\n";
    }
    if (command === 'dpkg-deb') {
      const extracted = args[2];
      const target = path.join(extracted, 'usr', 'lib', 'x86_64-linux-gnu');
      await fs.mkdir(target, { recursive: true });
      await fs.writeFile(path.join(target, 'libhidapi-hidraw.so.0.0.0'), 'library');
      await fs.symlink('libhidapi-hidraw.so.0.0.0', path.join(target, 'libhidapi-hidraw.so.0'));
      return '';
    }
    throw new Error(`unexpected command ${command}`);
  }
  async function download(url, file) {
    downloads.push(url);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, 'deb');
  }
  return { execute, download, downloads, commands, libDir };
}

async function binaryFixture(t, root) {
  const binary = path.join(root, 'local', 'bin', 'openocd');
  await fs.mkdir(path.dirname(binary), { recursive: true });
  await fs.writeFile(binary, 'elf-binary-content');
  await fs.chmod(binary, 0o755);
  return binary;
}

test('missing Linux libraries are downloaded beside the binary and a wrapper makes them loadable', async t => {
  const root = await workspace(t);
  const binary = await binaryFixture(t, root);
  const tools = fakeTools(root);
  const result = await repairSharedLibraries(binary, { platform: 'linux', execute: tools.execute, download: tools.download });
  assert.equal(result.repaired, true, JSON.stringify(result));
  assert.deepEqual(result.libraries, ['libhidapi-hidraw.so.0']);
  assert.deepEqual(result.installed, ['libhidapi-hidraw.so.0']);
  assert.deepEqual(result.unresolved, []);
  assert.deepEqual(tools.downloads, ['http://archive.ubuntu.com/ubuntu/pool/universe/h/hidapi/libhidapi-hidraw0_0.14.0-1build1_amd64.deb']);
  assert.ok(tools.commands.some(entry => entry.command === 'apt-get' && entry.args.join(' ') === 'download --print-uris libhidapi-hidraw0'));
  assert.ok(tools.commands.some(entry => entry.command === 'dpkg-deb'));

  const wrapper = await fs.readFile(binary, 'utf8');
  assert.match(wrapper, /^#!\/bin\/sh/);
  assert.match(wrapper, /LD_LIBRARY_PATH="\$here\/\.\.\/lib/);
  assert.match(wrapper, /exec "\$here\/openocd\.bin" "\$@"/);
  assert.equal(await fs.readFile(`${binary}.bin`, 'utf8'), 'elf-binary-content');
  if (process.platform !== 'win32') assert.ok((await fs.stat(binary)).mode & 0o111);

  const libDir = path.join(root, 'local', 'lib');
  assert.equal(await fs.readFile(path.join(libDir, 'libhidapi-hidraw.so.0.0.0'), 'utf8'), 'library');
  assert.equal(await fs.readlink(path.join(libDir, 'libhidapi-hidraw.so.0')), 'libhidapi-hidraw.so.0.0.0');

  const second = await repairSharedLibraries(binary, { platform: 'linux', execute: tools.execute, download: tools.download });
  assert.equal(second.repaired, true);
  assert.equal(tools.downloads.length, 1);
});

test('repair is limited to Linux and leaves other platforms untouched', async t => {
  const root = await workspace(t);
  const binary = await binaryFixture(t, root);
  const tools = fakeTools(root);
  const result = await repairSharedLibraries(binary, { platform: 'win32', execute: tools.execute, download: tools.download });
  assert.equal(result.repaired, false);
  assert.deepEqual(result.libraries, []);
  assert.equal(await fs.readFile(binary, 'utf8'), 'elf-binary-content');
  assert.equal(tools.commands.length, 0);
});

test('unknown libraries and failed package downloads are reported without wrapping the binary', async t => {
  const root = await workspace(t);
  const binary = await binaryFixture(t, root);
  const unknown = fakeTools(root, { missing: ['libmystery.so.9'] });
  const unknownResult = await repairSharedLibraries(binary, { platform: 'linux', execute: unknown.execute, download: unknown.download });
  assert.equal(unknownResult.repaired, false);
  assert.deepEqual(unknownResult.unresolved, ['libmystery.so.9']);
  assert.equal(unknownResult.packages['libmystery.so.9'], '');
  assert.equal(await fs.readFile(binary, 'utf8'), 'elf-binary-content');

  const offlineBinary = path.join(root, 'offline', 'bin', 'openocd');
  await fs.mkdir(path.dirname(offlineBinary), { recursive: true });
  await fs.writeFile(offlineBinary, 'elf-binary-content');
  const offline = fakeTools(path.join(root, 'offline'), { apt: false });
  const offlineResult = await repairSharedLibraries(offlineBinary, { platform: 'linux', execute: offline.execute, download: offline.download });
  assert.equal(offlineResult.repaired, false);
  assert.deepEqual(offlineResult.unresolved, ['libhidapi-hidraw.so.0']);
  assert.match(offlineResult.error, /Unable to locate package/);
  assert.equal(await fs.readFile(offlineBinary, 'utf8'), 'elf-binary-content');

  const attempts = offline.commands.filter(entry => entry.command === 'apt-get').length;
  const repeated = await repairSharedLibraries(offlineBinary, { platform: 'linux', execute: offline.execute, download: offline.download });
  assert.equal(repeated.repaired, false);
  assert.equal(offline.commands.filter(entry => entry.command === 'apt-get').length, attempts, 'failed repairs are not retried immediately');
});

test('legacy libtinfo5 is fetched from the Ubuntu pool when apt cannot locate it', async t => {
  const root = await workspace(t);
  const binary = path.join(root, 'toolchain', 'bin', 'riscv32-elf-clang');
  await fs.mkdir(path.dirname(binary), { recursive: true });
  await fs.writeFile(binary, 'launcher');
  await fs.chmod(binary, 0o755);
  const libDir = path.join(root, 'toolchain', 'lib');
  const downloads = [];
  const commands = [];
  async function execute(command, args, options = {}) {
    commands.push({ command, args });
    if (command === 'ldd') {
      const env = options.env || {};
      const provided = String(env.LD_LIBRARY_PATH || '').split(path.delimiter).includes(libDir);
      return provided ? '\tlibc.so.6 => /lib/x86_64-linux-gnu/libc.so.6 (0x0)\n' : '\tlibc.so.6 => /lib/x86_64-linux-gnu/libc.so.6 (0x0)\n';
    }
    if (command === 'apt-get') throw new Error('E: Unable to locate package libtinfo5');
    if (command === 'dpkg-deb') {
      const extracted = args[2];
      const target = path.join(extracted, 'lib', 'x86_64-linux-gnu');
      await fs.mkdir(target, { recursive: true });
      await fs.writeFile(path.join(target, 'libtinfo.so.5.9'), 'legacy tinfo');
      await fs.symlink('libtinfo.so.5.9', path.join(target, 'libtinfo.so.5'));
      return '';
    }
    throw new Error(`unexpected command ${command}`);
  }
  async function download(url, file) {
    downloads.push(url);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, 'deb');
  }
  const result = await repairSharedLibraries(binary, { platform: 'linux', libraries: ['libtinfo.so.5'], execute, download, arch: 'x64' });
  assert.equal(result.repaired, true, JSON.stringify(result));
  assert.deepEqual(result.libraries, ['libtinfo.so.5']);
  assert.deepEqual(result.installed, ['libtinfo.so.5']);
  assert.match(downloads[0], /archive\.ubuntu\.com\/ubuntu\/pool\/universe\/n\/ncurses\/libtinfo5_.*_amd64\.deb$/);
  assert.equal(await fs.readFile(path.join(libDir, 'libtinfo.so.5.9'), 'utf8'), 'legacy tinfo');
  assert.match(await fs.readFile(binary, 'utf8'), /exec "\$here\/riscv32-elf-clang\.bin" "\$@"/);
});

test('a loading error on a static launcher supplies the missing library hint', async t => {
  const root = await workspace(t);
  const binary = path.join(root, 'toolchain', 'bin', 'riscv32-elf-clang');
  await fs.mkdir(path.dirname(binary), { recursive: true });
  await fs.writeFile(binary, 'launcher');
  await fs.chmod(binary, 0o755);
  const libDir = path.join(root, 'toolchain', 'lib');
  const downloads = [];
  async function execute(command, args, options = {}) {
    if (command === 'ldd') {
      const provided = String((options.env || {}).LD_LIBRARY_PATH || '').split(path.delimiter).includes(libDir);
      return provided ? '\tlibc.so.6 => /lib/x86_64-linux-gnu/libc.so.6 (0x0)\n' : 'not a dynamic executable\n';
    }
    if (command === 'apt-get') return "'http://archive.ubuntu.com/ubuntu/pool/main/h/hidapi/libhidapi-hidraw0_0.14.0-1build1_amd64.deb' libhidapi-hidraw0_0.14.0-1build1_amd64.deb 1 SHA512:0\n";
    if (command === 'dpkg-deb') {
      const target = path.join(args[2], 'usr', 'lib', 'x86_64-linux-gnu');
      await fs.mkdir(target, { recursive: true });
      await fs.writeFile(path.join(target, 'libhidapi-hidraw.so.0.0.0'), 'hidapi');
      await fs.symlink('libhidapi-hidraw.so.0.0.0', path.join(target, 'libhidapi-hidraw.so.0'));
      return '';
    }
    throw new Error(`unexpected command ${command}`);
  }
  async function download(url, file) { downloads.push(url); await fs.mkdir(path.dirname(file), { recursive: true }); await fs.writeFile(file, 'deb'); }
  assert.equal((await repairSharedLibraries(binary, { platform: 'linux', execute, download })).repaired, false);
  const result = await repairSharedLibraries(binary, { platform: 'linux', libraries: ['libhidapi-hidraw.so.0'], execute, download });
  assert.equal(result.repaired, true, JSON.stringify(result));
  assert.deepEqual(result.installed, ['libhidapi-hidraw.so.0']);
  assert.equal(downloads.length, 1);
});

test('libtinfo5 falls back to a compatible system libtinfo.so.6 when downloads fail', async t => {
  const root = await workspace(t);
  const binary = path.join(root, 'toolchain', 'bin', 'riscv32-elf-clang');
  await fs.mkdir(path.dirname(binary), { recursive: true });
  await fs.writeFile(binary, 'launcher');
  await fs.chmod(binary, 0o755);
  const systemLib = path.join(root, 'system', 'libtinfo.so.6');
  await fs.mkdir(path.dirname(systemLib), { recursive: true });
  await fs.writeFile(systemLib, 'system tinfo');
  const libDir = path.join(root, 'toolchain', 'lib');
  async function execute(command, args, options = {}) {
    if (command === 'ldd') {
      const provided = String((options.env || {}).LD_LIBRARY_PATH || '').split(path.delimiter).includes(libDir);
      return provided ? '\tlibc.so.6 => /lib/x86_64-linux-gnu/libc.so.6 (0x0)\n' : '\tlibtinfo.so.5 => not found\n';
    }
    if (command === 'apt-get') throw new Error('E: Unable to locate package libtinfo5');
    if (command === 'ldconfig') return `\tlibtinfo.so.6 (libc6,x86-64) => ${systemLib}\n`;
    throw new Error(`unexpected command ${command}`);
  }
  const result = await repairSharedLibraries(binary, { platform: 'linux', execute, download: async () => { throw new Error('offline'); }, arch: 'x64' });
  assert.equal(result.repaired, true, JSON.stringify(result));
  assert.deepEqual(result.unresolved, []);
  assert.equal(await fs.readFile(path.join(libDir, 'libtinfo.so.5'), 'utf8'), 'system tinfo');
  assert.match(await fs.readFile(binary, 'utf8'), /LD_LIBRARY_PATH="\$here\/\.\.\/lib/);
});
