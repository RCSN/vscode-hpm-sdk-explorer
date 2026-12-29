'use strict';

const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { t } = require('./i18n');
const { downloadFile } = require('./downloader');

// Linux builds of the bundled tools (notably HPMicro OpenOCD) are dynamically
// linked against system libraries that are not always installed. The table maps
// the missing SONAME to the Ubuntu/Debian package that provides it.
const LIBRARY_PACKAGES = {
  'libhidapi-hidraw.so.0': 'libhidapi-hidraw0',
  'libhidapi-libusb.so.0': 'libhidapi-libusb0',
  'libftdi1.so.2': 'libftdi1-2',
  'libusb-1.0.so.0': 'libusb-1.0-0',
  'libudev.so.1': 'libudev1',
  'libcap.so.2': 'libcap2',
  'libzstd.so.1': 'libzstd1',
  'libtinfo.so.5': 'libtinfo5'
};

// Older prebuilt toolchains (for example the Andes LLVM clang) still link
// against libraries such as libtinfo.so.5 that current Ubuntu releases no
// longer ship. The Ubuntu 22.04 pool keeps these packages available.
const PACKAGE_ARCHIVE_URLS = {
  libtinfo5: {
    amd64: [
      'http://archive.ubuntu.com/ubuntu/pool/universe/n/ncurses/libtinfo5_6.3-2ubuntu0.4_amd64.deb',
      'http://security.ubuntu.com/ubuntu/pool/universe/n/ncurses/libtinfo5_6.3-2ubuntu0.4_amd64.deb',
      'http://archive.ubuntu.com/ubuntu/pool/universe/n/ncurses/libtinfo5_6.3-2_amd64.deb'
    ]
  }
};

// When the original package cannot be fetched, the newer SONAME from the same
// library family usually covers the symbols a CLI tool uses.
const SONAME_FALLBACKS = {
  'libtinfo.so.5': 'libtinfo.so.6'
};

const debianArch = arch => ({ x64: 'amd64', arm64: 'arm64', ia32: 'i386', arm: 'armhf' })[arch] || arch;

const WRAPPER_SUFFIX = '.bin';
// Avoid retrying an unreachable package repository on every validation pass.
const failedAttempts = new Map();

function run(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    execFile(command, args, { windowsHide: true, timeout: 120000, maxBuffer: 8 * 1024 * 1024, ...options }, (error, stdout, stderr) => {
      if (error) reject(new Error(String(stderr || stdout || error.message).trim().slice(-400) || error.message));
      else resolve(String(stdout || ''));
    });
  });
}

function parseMissingLibraries(text) {
  const libraries = [];
  for (const line of String(text || '').split(/\r?\n/)) {
    const match = line.match(/^\s*(\S+)\s+=>\s+not found(?:\s|$)/);
    if (match && !libraries.includes(match[1])) libraries.push(match[1]);
  }
  return libraries;
}

function parseLoadingError(text) {
  const match = String(text || '').match(/error while loading shared libraries: ([^:\s]+):/i);
  return match ? [match[1]] : [];
}

async function runtimeBinary(binary) {
  const wrapped = binary + WRAPPER_SUFFIX;
  const stat = await fs.stat(wrapped).catch(() => null);
  return stat?.isFile() ? wrapped : binary;
}

async function missingLibraries(binary, { environment = process.env, execute = run } = {}) {
  try { return parseMissingLibraries(await execute('ldd', [binary], { env: environment })); }
  catch { return []; }
}

function libraryDir(binary) {
  const paths = String(binary).startsWith('/') ? path.posix : path;
  const directory = paths.dirname(binary);
  return paths.basename(directory) === 'bin' ? paths.join(paths.dirname(directory), 'lib') : paths.join(directory, 'lib');
}

async function copyLibraries(source, destination) {
  const copied = [];
  async function walk(directory) {
    const entries = await fs.readdir(directory, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const filename = path.join(directory, entry.name);
      if (entry.isDirectory()) { await walk(filename); continue; }
      if (!entry.name.includes('.so')) continue;
      const target = path.join(destination, entry.name);
      await fs.rm(target, { force: true }).catch(() => {});
      if (entry.isSymbolicLink()) {
        const link = await fs.readlink(filename).catch(() => '');
        if (link) await fs.symlink(path.basename(link), target).catch(() => {});
      } else if (entry.isFile()) await fs.copyFile(filename, target);
      copied.push(entry.name);
    }
  }
  await walk(source);
  return copied;
}

async function fetchPackageLibrary(packageName, destination, { download = downloadFile, execute = run, arch = process.arch } = {}) {
  const candidates = [];
  let aptError = null;
  try {
    const listing = await execute('apt-get', ['download', '--print-uris', packageName]);
    const match = listing.match(/'([^']+)'\s+(\S+)/);
    if (match) candidates.push({ url: match[1], filename: match[2] });
    else aptError = new Error(t("无法解析软件包 {0} 的下载地址。", packageName));
  } catch (error) {
    aptError = error;
  }
  for (const url of PACKAGE_ARCHIVE_URLS[packageName]?.[debianArch(arch)] || []) {
    candidates.push({ url, filename: url.split('/').pop() });
  }
  if (!candidates.length) throw aptError || new Error(t("无法解析软件包 {0} 的下载地址。", packageName));
  let lastError = aptError;
  for (const candidate of candidates) {
    const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'hpm-sdk-lib-'));
    try {
      const archive = path.join(temp, candidate.filename);
      await download(candidate.url, archive, {});
      const extracted = path.join(temp, 'extracted');
      await fs.mkdir(extracted, { recursive: true });
      await execute('dpkg-deb', ['-x', archive, extracted]);
      const copied = [];
      for (const relative of ['usr/lib', 'lib']) {
        const directory = path.join(extracted, relative);
        if ((await fs.stat(directory).catch(() => null))?.isDirectory()) copied.push(...await copyLibraries(directory, destination));
      }
      if (!copied.length) throw new Error(t("软件包 {0} 中没有可用的共享库。", packageName));
      return copied;
    } catch (error) {
      lastError = error;
    } finally {
      await fs.rm(temp, { recursive: true, force: true }).catch(() => {});
    }
  }
  throw lastError;
}

async function findSystemLibrary(soname, execute = run) {
  try {
    const listing = await execute('ldconfig', ['-p']);
    for (const line of String(listing).split(/\r?\n/)) {
      const match = line.match(/^\s*(\S+)\s+\([^)]*\)\s+=>\s+(\S+)/);
      if (match && (match[1] === soname || match[1].startsWith(`${soname}.`))) return match[2];
    }
  } catch { /* Fall through to the well-known library directories. */ }
  const directories = [
    '/lib/x86_64-linux-gnu', '/usr/lib/x86_64-linux-gnu',
    '/lib/aarch64-linux-gnu', '/usr/lib/aarch64-linux-gnu',
    '/usr/lib64', '/lib64', '/usr/lib', '/lib'
  ];
  for (const directory of directories) {
    const candidate = path.join(directory, soname);
    if ((await fs.stat(candidate).catch(() => null))?.isFile()) return candidate;
  }
  return '';
}

async function createWrapper(binary) {
  const real = binary + WRAPPER_SUFFIX;
  if (await fs.stat(real).then(stat => stat.isFile(), () => false)) return real;
  const relativeLib = path.relative(path.dirname(real), libraryDir(binary)).split(path.sep).join('/');
  await fs.rename(binary, real);
  const script = [
    '#!/bin/sh',
    '# Generated by HPM SDK Explorer so the program finds its bundled libraries.',
    'here=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)',
    `LD_LIBRARY_PATH="$here/${relativeLib}\${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"`,
    'export LD_LIBRARY_PATH',
    `exec "$here/${path.basename(real)}" "$@"`,
    ''
  ].join('\n');
  await fs.writeFile(binary, script);
  await fs.chmod(binary, 0o755).catch(() => {});
  return real;
}

/**
 * Downloads the missing shared libraries next to the executable and wraps the
 * binary so the dynamic loader finds them. No root privileges are required.
 */
async function repairSharedLibraries(binary, {
  platform = process.platform, packages = LIBRARY_PACKAGES, download = downloadFile, execute = run, retryAfterMs = 5 * 60 * 1000, libraries = [], arch = process.arch
} = {}) {
  const result = { repaired: false, libraries: [], installed: [], unresolved: [], packages: {}, error: '' };
  if (platform !== 'linux' || !binary) return result;
  const real = await runtimeBinary(binary);
  let missing = await missingLibraries(real, { execute });
  if (!missing.length && Array.isArray(libraries)) missing = [...new Set(libraries.filter(Boolean))];
  if (!missing.length) { failedAttempts.delete(real); return result; }
  result.libraries = missing;
  for (const soname of missing) result.packages[soname] = packages[soname] || '';
  const previous = failedAttempts.get(real);
  if (previous && Date.now() - previous.at < retryAfterMs) {
    result.unresolved = [...missing];
    result.error = previous.error;
    return result;
  }
  const destination = libraryDir(real);
  try { await fs.mkdir(destination, { recursive: true }); }
  catch (error) {
    failedAttempts.set(real, { at: Date.now(), error: error.message || String(error) });
    result.unresolved = [...missing];
    result.error = error.message || String(error);
    return result;
  }
  for (const soname of missing) {
    const present = await fs.stat(path.join(destination, soname)).then(stat => stat.isFile(), () => false);
    if (present) { result.installed.push(soname); continue; }
    const packageName = packages[soname];
    let failure = null;
    if (packageName) {
      try {
        await fetchPackageLibrary(packageName, destination, { download, execute, arch });
        result.installed.push(soname);
        continue;
      } catch (error) { failure = error; }
    }
    const fallback = SONAME_FALLBACKS[soname];
    if (fallback) {
      const source = await findSystemLibrary(fallback, execute);
      if (source) {
        try {
          await fs.copyFile(source, path.join(destination, soname));
          result.installed.push(soname);
          continue;
        } catch (error) { failure = error; }
      }
    }
    result.unresolved.push(soname);
    if (failure) result.error = failure.message || String(failure);
  }
  if (!result.installed.length) {
    failedAttempts.set(real, { at: Date.now(), error: result.error });
    return result;
  }
  try { await createWrapper(binary); }
  catch (error) { result.error = error.message || String(error); }
  const environment = { ...process.env, LD_LIBRARY_PATH: [destination, process.env.LD_LIBRARY_PATH].filter(Boolean).join(path.delimiter) };
  const remaining = await missingLibraries(real, { environment, execute });
  result.unresolved = [...new Set([...result.unresolved, ...remaining])];
  result.repaired = remaining.length === 0;
  if (result.repaired) { result.error = ''; failedAttempts.delete(real); }
  else failedAttempts.set(real, { at: Date.now(), error: result.error });
  return result;
}

module.exports = {
  LIBRARY_PACKAGES, PACKAGE_ARCHIVE_URLS, SONAME_FALLBACKS, WRAPPER_SUFFIX, parseMissingLibraries, parseLoadingError,
  missingLibraries, libraryDir, findSystemLibrary, repairSharedLibraries
};
