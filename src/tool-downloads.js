'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { t } = require('./i18n');
const { slash } = require('./catalog');
const { VARIANTS, ZCC_URL, compilerName } = require('./toolchains');
const { downloadFile, fetchJson } = require('./downloader');
const { extractArchive } = require('./archive');
const linuxDeps = require('./linux-deps');

// Terapines publishes installer metadata through its public product API, which
// lets us pick the installer matching the current OS without a hard-coded link.
const ZCC_CATALOG = 'https://www.terapines.com/api/products/ZCC_Installer';
const ZCC_PLATFORMS = { 'win32-x64': 'Windows', 'linux-x64': 'Linux' };

// Pinned upstream releases. Update the version and URL together when upgrading;
// these are the same artifacts the HPM SDK "get started" guide points at.
// Components sharing a field are selected by HPM_SDK_TOOLCHAIN_VARIANT.
const COMPONENTS = [
  {
    id: 'gcc',
    field: 'GNURISCV_TOOLCHAIN_PATH',
    variants: ['gcc'],
    label: 'GCC 工具链',
    directory: 'riscv-gnu-toolchain',
    sources: {
      'win32-x64': 'https://github.com/hpmicro/riscv-gnu-toolchain/releases/download/2023.10.18/rv32imac_zicsr_zifencei_multilib_b_ext-win.zip',
      'linux-x64': 'https://github.com/hpmicro/riscv-gnu-toolchain/releases/download/2023.10.18/rv32imac_zicsr_zifencei_multilib_b_ext-linux.tar.gz',
      'darwin-x64': 'https://github.com/hpmicro/riscv-gnu-toolchain/releases/download/2023.10.18/riscv32-unknown-elf-newlib-multilib-2023.10.18-macos-intel.tar.gz'
    }
  },
  {
    id: 'andes',
    field: 'GNURISCV_TOOLCHAIN_PATH',
    variants: ['nds-gcc', 'nds-llvm'],
    label: 'Andes 工具链',
    directory: 'andes-toolchain',
    sources: {
      'win32-x64': 'https://github.com/andestech/Andes-Development-Kit/releases/download/ast-v5_4_1-release-windows/nds32le-elf-newlib-v5.txz',
      'linux-x64': 'https://github.com/andestech/Andes-Development-Kit/releases/download/ast-v5_4_1-release-linux/nds32le-elf-newlib-v5.txz'
    }
  },
  {
    id: 'zcc',
    field: 'GNURISCV_TOOLCHAIN_PATH',
    variants: ['zcc'],
    label: 'ZCC 工具链',
    directory: 'zcc',
    installer: 'terapines',
    catalog: ZCC_CATALOG,
    platforms: ZCC_PLATFORMS
  },
  {
    id: 'openocd',
    field: 'OPENOCD',
    label: 'OpenOCD',
    directory: 'openocd',
    sources: {
      'win32-x64': 'https://github.com/hpmicro/riscv-openocd/releases/download/hpm_xpi_v0.5.0/openocd-windows-i686.zip',
      'linux-x64': 'https://github.com/hpmicro/riscv-openocd/releases/download/hpm_xpi_v0.5.0/openocd-linux-x86_64.tar.gz',
      'darwin-x64': 'https://github.com/hpmicro/riscv-openocd/releases/download/hpm_xpi_v0.5.0/openocd-macos-x86_64.tar.gz',
      'darwin-arm64': 'https://github.com/hpmicro/riscv-openocd/releases/download/hpm_xpi_v0.5.0/openocd-macos-arm64.tar.gz'
    }
  },
  {
    id: 'cmake',
    field: 'CMAKE',
    label: 'CMake',
    directory: 'cmake',
    sources: {
      'win32-x64': 'https://github.com/Kitware/CMake/releases/download/v3.31.12/cmake-3.31.12-windows-x86_64.zip',
      'linux-x64': 'https://github.com/Kitware/CMake/releases/download/v3.31.12/cmake-3.31.12-linux-x86_64.tar.gz',
      'linux-arm64': 'https://github.com/Kitware/CMake/releases/download/v3.31.12/cmake-3.31.12-linux-aarch64.tar.gz',
      'darwin-x64': 'https://github.com/Kitware/CMake/releases/download/v3.31.12/cmake-3.31.12-macos-universal.tar.gz',
      'darwin-arm64': 'https://github.com/Kitware/CMake/releases/download/v3.31.12/cmake-3.31.12-macos-universal.tar.gz'
    }
  },
  {
    id: 'ninja',
    field: 'NINJA',
    label: 'Ninja',
    directory: 'ninja',
    sources: {
      'win32-x64': 'https://github.com/ninja-build/ninja/releases/download/v1.13.2/ninja-win.zip',
      'linux-x64': 'https://github.com/ninja-build/ninja/releases/download/v1.13.2/ninja-linux.zip',
      'linux-arm64': 'https://github.com/ninja-build/ninja/releases/download/v1.13.2/ninja-linux-aarch64.zip',
      'darwin-x64': 'https://github.com/ninja-build/ninja/releases/download/v1.13.2/ninja-mac.zip',
      'darwin-arm64': 'https://github.com/ninja-build/ninja/releases/download/v1.13.2/ninja-mac.zip'
    }
  }
];

const BINARIES = { OPENOCD: 'openocd', CMAKE: 'cmake', NINJA: 'ninja' };

// Toolchains that only ship through a vendor portal (account/license) cannot be
// downloaded unattended; these guides explain where to get them instead.
const MANUAL_GUIDES = {
  zcc: { label: 'ZCC', url: ZCC_URL },
  'nds-gcc': { label: 'Andes 工具链', url: 'https://github.com/andestech/Andes-Development-Kit/releases' },
  'nds-llvm': { label: 'Andes 工具链', url: 'https://github.com/andestech/Andes-Development-Kit/releases' }
};

function platformKey(platform = process.platform, arch = process.arch) {
  return `${platform}-${arch}`;
}

function componentFor(field, variant = '') {
  const matches = COMPONENTS.filter(component => component.field === field);
  if (!matches.length) return null;
  if (!variant) return matches[0];
  return matches.find(component => (component.variants || []).includes(variant)) || null;
}

function labelFor(field, variant = '') {
  const component = componentFor(field, variant);
  if (component) return component.label;
  if (field === 'GNURISCV_TOOLCHAIN_PATH' && MANUAL_GUIDES[variant]) return MANUAL_GUIDES[variant].label;
  return field;
}

function artifactFor(field, platform = process.platform, arch = process.arch, variant = '') {
  const component = componentFor(field, variant);
  if (!component) return null;
  const key = platformKey(platform, arch);
  if (component.installer) {
    const platformName = component.platforms?.[key];
    if (!platformName) return null;
    return {
      field, id: component.id, variant: variant || (component.variants || [''])[0], label: component.label,
      directory: component.directory, archive: 'installer', installer: component.installer, catalog: component.catalog, platformName
    };
  }
  const url = component.sources?.[key];
  if (!url) return null;
  const filename = decodeURIComponent(new URL(url).pathname.split('/').pop());
  const archive = filename.endsWith('.zip') ? 'zip'
    : filename.endsWith('.tar.gz') || filename.endsWith('.tgz') ? 'tar.gz'
      : filename.endsWith('.tar.xz') || filename.endsWith('.txz') ? 'tar.xz' : '';
  if (!archive) return null;
  return { field, id: component.id, variant: variant || (component.variants || [''])[0], label: component.label, directory: component.directory, url, filename, archive };
}

function availability(platform = process.platform, arch = process.arch) {
  const result = {};
  const key = platformKey(platform, arch);
  for (const component of COMPONENTS) {
    const downloadable = component.platforms ? !!component.platforms[key] : !!component.sources[key];
    if (!downloadable) continue;
    const entry = result[component.field] || (result[component.field] = { variants: [], components: [] });
    if (!entry.components.includes(component.id)) entry.components.push(component.id);
    for (const variant of component.variants || ['']) if (!entry.variants.includes(variant)) entry.variants.push(variant);
  }
  // The toolchain entry always stays visible so the vendor guide for variants
  // without a direct download can be reached from the environment page.
  const toolchain = result.GNURISCV_TOOLCHAIN_PATH || (result.GNURISCV_TOOLCHAIN_PATH = { variants: [], components: [] });
  for (const variant of Object.keys(MANUAL_GUIDES)) if (!toolchain.variants.includes(variant)) toolchain.variants.push(variant);
  return result;
}

function guideFor(field, variant = '', platform = process.platform, arch = process.arch) {
  if (field !== 'GNURISCV_TOOLCHAIN_PATH' || artifactFor(field, platform, arch, variant)) return null;
  const guide = MANUAL_GUIDES[variant];
  if (!guide) return null;
  if (variant === 'zcc') return {
    label: t(guide.label), url: guide.url,
    message: t("当前平台（{0}）没有可自动下载的 ZCC 安装器（ZCC 仅提供 Windows / Linux x64 版本），请从兆松科技官网下载：{1}。安装后点击“…”选择工具链目录。", platformKey(platform, arch), guide.url)
  };
  return {
    label: t(guide.label), url: guide.url,
    message: t("当前平台（{0}）没有可自动下载的 Andes 工具链，请从 {1} 下载后解压，再点击“…”选择工具链目录。", platformKey(platform, arch), guide.url)
  };
}

function defaultInstallRoot() {
  return path.join(os.homedir(), 'hpm-sdk-tools');
}

function defaultDestination(field, variant = '', root = defaultInstallRoot()) {
  const component = componentFor(field, variant);
  return component ? path.join(root, component.directory) : root;
}

async function validateDestination(value) {
  const text = String(value || '').trim();
  if (!text) return t("请输入安装目录。");
  if (!path.isAbsolute(text)) return t("请使用绝对路径，例如 {0}", defaultDestination('CMAKE'));
  const stat = await fsp.stat(text).catch(() => null);
  if (stat && !stat.isDirectory()) return t("所选路径不是文件夹。");
  if (stat?.isDirectory()) {
    const entries = await fsp.readdir(text).catch(() => []);
    if (entries.length) return t("安装目录必须为空文件夹，或填写尚未创建的新目录。");
  }
  return '';
}

async function walkFiles(root, { maxDepth = 8, maxFiles = 60000 } = {}) {
  const files = [];
  const queue = [{ directory: root, depth: 0 }];
  while (queue.length && files.length < maxFiles) {
    const { directory, depth } = queue.shift();
    let entries;
    try { entries = await fsp.readdir(directory, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      const filename = path.join(directory, entry.name);
      if (entry.isDirectory()) { if (depth < maxDepth) queue.push({ directory: filename, depth: depth + 1 }); }
      else if (entry.isFile()) files.push(filename);
    }
  }
  return files;
}

async function ensureExecutable(filename, platform) {
  if (platform === 'win32') return;
  const stat = await fsp.stat(filename).catch(() => null);
  if (!stat?.isFile() || (stat.mode & 0o111)) return;
  await fsp.chmod(filename, stat.mode | 0o755).catch(() => {});
}

async function ensureToolchainExecutables(root, platform) {
  if (platform === 'win32') return;
  const bin = path.join(root, 'bin');
  const entries = await fsp.readdir(bin, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) if (entry.isFile()) await ensureExecutable(path.join(bin, entry.name), platform);
}

async function locateInstalled(field, directory, { triplet = 'riscv32-unknown-elf', platform = process.platform, preferred = '' } = {}) {
  const suffix = platform === 'win32' ? '.exe' : '';
  const files = await walkFiles(directory);
  const rank = filename => {
    const parts = filename.split(/[\\/]/);
    const depth = parts.length - path.resolve(directory).split(/[\\/]/).length;
    return (parts[parts.length - 2] === 'bin' ? 0 : 10) + depth;
  };
  files.sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
  if (field === 'GNURISCV_TOOLCHAIN_PATH') {
    const names = new Map(VARIANTS.map(variant => [compilerName(variant, triplet) + suffix, variant]));
    const matches = [];
    for (const filename of files) {
      const variant = names.get(path.basename(filename));
      if (!variant || path.basename(path.dirname(filename)) !== 'bin') continue;
      matches.push({ filename, variant });
    }
    if (!matches.length) return null;
    matches.sort((a, b) => VARIANTS.indexOf(a.variant) - VARIANTS.indexOf(b.variant) || a.filename.localeCompare(b.filename));
    const chosen = matches.find(match => match.variant === preferred) || matches[0];
    const root = path.dirname(path.dirname(chosen.filename));
    await ensureExecutable(chosen.filename, platform);
    await ensureToolchainExecutables(root, platform);
    return { value: slash(root), variant: chosen.variant };
  }
  const name = BINARIES[field];
  if (!name) return null;
  const filename = files.find(file => path.basename(file) === name + suffix);
  if (!filename) return null;
  await ensureExecutable(filename, platform);
  return { value: slash(filename) };
}

function compareVersions(a, b) {
  const left = String(a || '').split('.').map(value => Number.parseInt(value, 10) || 0);
  const right = String(b || '').split('.').map(value => Number.parseInt(value, 10) || 0);
  for (let index = 0; index < Math.max(left.length, right.length); index++) {
    const delta = (left[index] || 0) - (right[index] || 0);
    if (delta) return delta;
  }
  return 0;
}

async function resolveZccInstaller({ platform = process.platform, arch = process.arch, fetchCatalog = fetchJson } = {}) {
  const platformName = ZCC_PLATFORMS[platformKey(platform, arch)];
  if (!platformName) throw new Error(t("当前平台（{0}）没有可自动下载的 ZCC 安装器。", platformKey(platform, arch)));
  let catalog;
  try { catalog = await fetchCatalog(ZCC_CATALOG); }
  catch (error) { throw new Error(t("无法获取 ZCC 下载信息：{0}", error.message || String(error))); }
  const versions = Array.isArray(catalog?.versions) ? catalog.versions : [];
  const latest = versions
    .filter(item => item && item.platform === platformName && item.version && item.tarballName && item.is_restricted !== true)
    .sort((a, b) => (Number(b.released_at) || 0) - (Number(a.released_at) || 0) || compareVersions(b.version, a.version))[0];
  if (!latest) throw new Error(t("ZCC 下载列表中找不到适用于 {0} 的安装器。", platformName));
  return {
    version: latest.version,
    platform: platformName,
    filename: latest.tarballName,
    url: `${ZCC_CATALOG}/versions/${encodeURIComponent(latest.version)}/archives/${encodeURIComponent(latest.tarballName)}`,
    size: Number(latest.tarballSize) || 0,
    md5: latest.tarballMD5 || ''
  };
}

function terapinesStateFiles(platform = process.platform, env = process.env, home = os.homedir()) {
  const files = [];
  if (platform === 'win32') {
    for (const root of [env.LOCALAPPDATA, env.APPDATA]) if (root) files.push(path.join(root, 'terapines', 'product-manager-next', 'installations.json'));
  } else if (platform === 'linux') {
    files.push(path.join(env.XDG_DATA_HOME || path.join(home, '.local', 'share'), 'terapines', 'product-manager-next', 'installations.json'));
  }
  return [...new Set(files)];
}

async function findInstalledZcc({ platform = process.platform, arch = process.arch, env = process.env, home = os.homedir(), triplet = 'riscv32-unknown-elf' } = {}) {
  if (!ZCC_PLATFORMS[platformKey(platform, arch)]) return null;
  for (const file of terapinesStateFiles(platform, env, home)) {
    const text = await fsp.readFile(file, 'utf8').catch(() => null);
    if (!text) continue;
    let state;
    try { state = JSON.parse(text); } catch { continue; }
    const toolchains = (Array.isArray(state?.toolchains) ? state.toolchains : [])
      .filter(item => item && /^zcc$/i.test(String(item.name || '')) && item.installPath)
      .sort((a, b) => (Number(b.releasedAt) || 0) - (Number(a.releasedAt) || 0) || compareVersions(b.version, a.version));
    for (const item of toolchains) {
      if ((await fsp.stat(item.installPath).catch(() => null))?.isDirectory() !== true) continue;
      const located = await locateInstalled('GNURISCV_TOOLCHAIN_PATH', item.installPath, { triplet, platform, preferred: 'zcc' });
      if (located?.variant === 'zcc') return located;
    }
  }
  return null;
}

async function fileMd5(filename) {
  const hash = crypto.createHash('md5');
  for await (const chunk of fs.createReadStream(filename)) hash.update(chunk);
  return hash.digest('hex');
}

function runInstallerProcess(file, args, { timeout = 30 * 60 * 1000, onOutput } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const append = (current, chunk) => current.length + chunk.length > 2 * 1024 * 1024 ? current : current + chunk;
    const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, timeout);
    child.stdout?.on('data', chunk => { const text = chunk.toString(); stdout = append(stdout, text); onOutput?.(text); });
    child.stderr?.on('data', chunk => { const text = chunk.toString(); stderr = append(stderr, text); onOutput?.(text); });
    child.on('error', error => { clearTimeout(timer); reject(error); });
    child.on('close', code => {
      clearTimeout(timer);
      if (timedOut) { reject(new Error(t("ZCC 安装程序运行超时。"))); return; }
      if (code === 0) resolve({ stdout, stderr });
      else reject(new Error((stderr || stdout).trim().slice(-400) || `exit code ${code}`));
    });
  });
}

async function installZcc(field, destination, {
  platform = process.platform, arch = process.arch, triplet = 'riscv32-unknown-elf', variant = '',
  onProgress, download = downloadFile, resolveInstaller = resolveZccInstaller, runInstaller = runInstallerProcess
} = {}) {
  const artifact = artifactFor(field, platform, arch, variant);
  if (!artifact?.installer) throw new Error(t("当前平台没有可自动下载的 {0}，请手动选择已安装的程序或目录。", labelFor(field, variant)));
  if (!destination || !path.isAbsolute(destination)) throw new Error(t("请选择绝对路径作为安装目录。"));
  const existing = await fsp.stat(destination).catch(() => null);
  if (existing && !existing.isDirectory()) throw new Error(t("所选路径不是文件夹。"));
  if (existing?.isDirectory() && (await fsp.readdir(destination)).length) throw new Error(t("安装目录必须为空：{0}", destination));
  onProgress?.({ phase: 'resolve' });
  const installer = await resolveInstaller({ platform, arch });
  const temp = await fsp.mkdtemp(path.join(os.tmpdir(), 'hpm-sdk-explorer-'));
  const pmPath = path.join(path.dirname(path.resolve(destination)), 'terapines');
  const pmExisted = !!(await fsp.stat(pmPath).catch(() => null));
  try {
    const installerFile = path.join(temp, installer.filename);
    onProgress?.({ phase: 'download', received: 0, total: installer.size || 0 });
    await download(installer.url, installerFile, {
      onProgress: progress => onProgress?.({ phase: 'download', received: progress.received, total: progress.total })
    });
    if (installer.md5 && await fileMd5(installerFile) !== String(installer.md5).toLowerCase()) throw new Error(t("ZCC 安装文件校验失败（MD5 不一致）。"));
    if (platform !== 'win32') await fsp.chmod(installerFile, 0o755);
    onProgress?.({ phase: 'install', percent: 0 });
    let lastPercent = -1;
    const result = await runInstaller(installerFile, [
      'install', '--install-path', destination, '--pm-install-path', pmPath, '--no-env', '--skip-pm-update', '-y'
    ], {
      platform,
      onOutput: text => {
        const matches = [...String(text).matchAll(/(\d{1,3})%/g)];
        if (!matches.length) return;
        const percent = Math.min(100, Number(matches[matches.length - 1][1]));
        if (percent === lastPercent) return;
        lastPercent = percent;
        onProgress?.({ phase: 'install', percent });
      }
    });
    let located = await locateInstalled(field, destination, { triplet, platform, preferred: 'zcc' });
    if (!located) {
      const output = `${result?.stdout || ''}\n${result?.stderr || ''}`;
      const match = /already installed at\s+(.+?)(?:\r?\n|$)/i.exec(output);
      const reused = match?.[1]?.trim();
      if (reused) located = await locateInstalled(field, reused, { triplet, platform, preferred: 'zcc' });
    }
    if (!located) throw new Error(t("ZCC 已安装到 {0}，但没有找到 bin/zcc，请手动检查该目录。", destination));
    return { ...located, artifact: { ...artifact, version: installer.version, url: installer.url, filename: installer.filename }, libraries: null };
  } catch (error) {
    if (!pmExisted) await fsp.rm(pmPath, { recursive: true, force: true }).catch(() => {});
    await fsp.rm(destination, { recursive: true, force: true }).catch(() => {});
    throw error;
  } finally {
    await fsp.rm(temp, { recursive: true, force: true }).catch(() => {});
  }
}

async function installComponent(field, destination, {
  onProgress, platform = process.platform, arch = process.arch, triplet = 'riscv32-unknown-elf', variant = '',
  download = downloadFile, extract = extractArchive, resolveInstaller = resolveZccInstaller, runInstaller = runInstallerProcess
} = {}) {
  const artifact = artifactFor(field, platform, arch, variant);
  if (!artifact) throw new Error(t("当前平台没有可自动下载的 {0}，请手动选择已安装的程序或目录。", labelFor(field, variant)));
  if (artifact.installer) return installZcc(field, destination, { platform, arch, triplet, variant, onProgress, download, resolveInstaller, runInstaller });
  if (!destination || !path.isAbsolute(destination)) throw new Error(t("请选择绝对路径作为安装目录。"));
  await fsp.mkdir(destination, { recursive: true });
  const existing = await fsp.readdir(destination);
  if (existing.length) throw new Error(t("安装目录必须为空：{0}", destination));
  const temp = await fsp.mkdtemp(path.join(os.tmpdir(), 'hpm-sdk-explorer-'));
  try {
    const archiveFile = path.join(temp, artifact.filename);
    onProgress?.({ phase: 'download', received: 0, total: 0 });
    await download(artifact.url, archiveFile, {
      onProgress: progress => onProgress?.({ phase: 'download', received: progress.received, total: progress.total })
    });
    onProgress?.({ phase: 'extract' });
    await extract(archiveFile, destination, {
      onProgress: progress => onProgress?.({ phase: 'extract', processed: progress.processed })
    });
    const located = await locateInstalled(field, destination, { triplet, platform, preferred: variant });
    if (!located) throw new Error(t("已下载并解压到 {0}，但没有找到所需的程序，请手动检查该目录。", destination));
    let libraries = null;
    if (platform === 'linux' && field !== 'GNURISCV_TOOLCHAIN_PATH') {
      onProgress?.({ phase: 'libraries' });
      try { libraries = await linuxDeps.repairSharedLibraries(located.value, { platform }); }
      catch { /* Validation reports unresolved libraries with platform-specific advice. */ }
    }
    return { ...located, artifact, libraries };
  } catch (error) {
    await fsp.rm(destination, { recursive: true, force: true }).catch(() => {});
    throw error;
  } finally {
    await fsp.rm(temp, { recursive: true, force: true }).catch(() => {});
  }
}

module.exports = {
  COMPONENTS, MANUAL_GUIDES, ZCC_CATALOG, ZCC_PLATFORMS, platformKey, componentFor, labelFor, artifactFor, availability, guideFor,
  resolveZccInstaller, findInstalledZcc, installZcc, runInstallerProcess,
  defaultInstallRoot, defaultDestination, validateDestination, locateInstalled, installComponent, walkFiles
};
