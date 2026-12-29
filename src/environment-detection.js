'use strict';

const { t } = require('./i18n');

const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { execFile } = require('node:child_process');
const { resolveExecutable, TOOL_NAMES, FIELDS, compilerName } = require('./environment');
const { slash } = require('./catalog');
const { inspectToolchain, VARIANTS, downloadHint } = require('./toolchains');
const { findToolchainForVariant } = require('./toolchain-search');

const normalize = value => process.platform === 'win32' ? path.resolve(value).toLowerCase() : path.resolve(value);
const unique = values => [...new Map(values.filter(Boolean).map(value => [normalize(value), path.resolve(value)])).values()];
async function directory(value) { return !!value && !!(await fs.stat(value).catch(() => null))?.isDirectory(); }
async function sdk(value) { return !!value && !!(await fs.stat(path.join(value, 'cmake', 'application.cmake')).catch(() => null))?.isFile(); }
async function children(value) { return fs.readdir(value, { withFileTypes: true }).catch(() => []); }
async function toolchain(value, variant, triplet) {
  if (!value) return false;
  return !!(await fs.stat(path.join(value, 'bin', compilerName(variant, triplet) + (process.platform === 'win32' ? '.exe' : ''))).catch(() => null))?.isFile();
}
async function localRoots() {
  if (process.platform !== 'win32') return [os.homedir(), '/opt', '/usr/local'];
  return new Promise(resolve => execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', '[System.IO.DriveInfo]::GetDrives() | Where-Object { $_.DriveType -eq [System.IO.DriveType]::Fixed -and $_.IsReady } | ForEach-Object { $_.RootDirectory.FullName }'], { windowsHide: true, timeout: 2000, maxBuffer: 8192 }, (_error, stdout) => resolve(String(stdout || '').split(/\r?\n/).map(line => line.trim()).filter(Boolean))));
}
function ancestors(value) {
  const values = [];
  for (let current = path.resolve(value), count = 0; count < 5; count++) {
    values.push(current);
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return values;
}
const skipped = name => name.startsWith('.') || /^(?:windows|program files(?: \(x86\))?|programdata|\$recycle.bin|system volume information|node_modules|build(?:[-_].*)?|cmakefiles|output|\.git|tools|toolchains|soc|samples|boards)$/i.test(name);

async function findEnvironmentPackages({ hints = [], roots, maxDepth = 3, maxDirectories = 3500, timeoutMs = 4000, signal } = {}) {
  const found = new Map();
  const starts = unique(hints.flatMap(value => ancestors(value)));
  // Direct known ancestors are cheap and remain usable even when the wider search times out.
  async function inspect(value) {
    if (!/^sdk_env/i.test(path.basename(value))) return false;
    if (!await directory(path.join(value, 'tools')) && !await directory(path.join(value, 'toolchains'))) return false;
    found.set(normalize(value), slash(value));
    return true;
  }
  for (const value of starts) await inspect(value);
  const searchRoots = unique([...starts, ...(roots === undefined ? await localRoots() : roots)]);
  const queue = searchRoots.map(value => ({ value, depth: 0 }));
  const visited = new Set();
  const deadline = Date.now() + timeoutMs;
  let scanned = 0;
  while (queue.length && scanned < maxDirectories && Date.now() < deadline && !signal?.aborted) {
    const batch = queue.splice(0, 16).filter(item => {
      const key = normalize(item.value);
      if (visited.has(key)) return false;
      visited.add(key); return true;
    });
    await Promise.all(batch.map(async ({ value, depth }) => {
      scanned++;
      if (await inspect(value)) return;
      const entries = await children(value);
      for (const entry of entries) {
        if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
        const next = path.join(value, entry.name);
        if (/^sdk_env/i.test(entry.name)) await inspect(next);
        else if (depth < maxDepth && !skipped(entry.name)) queue.push({ value: next, depth: depth + 1 });
      }
    }));
  }
  return { packages: [...found.values()].sort((a, b) => a.localeCompare(b)), limited: queue.length > 0, scanned };
}

async function discoverEnvironment({ fallback = {}, pinned = {}, workspaceRoot = process.cwd(), environment = process.env, triplet = 'riscv32-unknown-elf', hints = [], roots, packages: knownPackages, packageRoot = '', preferPackage = false, strictVariant = false, signal } = {}) {
  const values = Object.fromEntries(FIELDS.map(key => [key, String(fallback[key] || '')]));
  const errors = {};
  const resolved = {};
  let variant = values.HPM_SDK_TOOLCHAIN_VARIANT || 'gcc';
  const options = { workspaceRoot, environment };
  const validSdk = await sdk(values.HPM_SDK_BASE);
  if (validSdk) resolved.HPM_SDK_BASE = slash(path.resolve(values.HPM_SDK_BASE));
  let selectedToolchain = await inspectToolchain(values.GNURISCV_TOOLCHAIN_PATH, { preferred: variant, triplet, workspaceRoot, environment, strict: strictVariant });
  if (!selectedToolchain.variant && strictVariant) {
    const found = await findToolchainForVariant(variant, { values, workspaceRoot, environment, triplet });
    if (found) selectedToolchain = found;
  }
  if (selectedToolchain.variant) { resolved.GNURISCV_TOOLCHAIN_PATH = slash(selectedToolchain.root); variant = selectedToolchain.variant; values.HPM_SDK_TOOLCHAIN_VARIANT = variant; }
  else if (strictVariant && selectedToolchain.candidates.length) errors.HPM_SDK_TOOLCHAIN_VARIANT = selectedToolchain.error;
  await Promise.all(Object.entries(TOOL_NAMES).map(async ([key, names]) => { resolved[key] = await resolveExecutable(values[key], names, options); }));
  const search = knownPackages ? { packages: knownPackages, limited: false } : await findEnvironmentPackages({ hints: [...hints, workspaceRoot, ...Object.values(resolved).filter(Boolean)], roots, signal });
  const packages = search.packages;
  if (packageRoot && !packages.some(value => normalize(value) === normalize(packageRoot))) {
    // A user may browse to a package beyond the bounded automatic search.
    if (/^sdk_env/i.test(path.basename(packageRoot)) && (await directory(path.join(packageRoot, 'tools')) || await directory(path.join(packageRoot, 'toolchains')))) packages.push(slash(path.resolve(packageRoot)));
    else { errors._global = t("所选目录不是有效的 sdk_env 环境包，请选择包含 tools 或 toolchains 的 sdk_env* 文件夹。"); packageRoot = ''; }
  }
  if (!packageRoot) {
    const scores = packages.map(base => ({ base, score: Object.values(resolved).filter(value => { if (!value) return false; const relative = path.relative(base, value); return relative && !relative.startsWith('..') && !path.isAbsolute(relative); }).length }));
    const highestScore = Math.max(0, ...scores.map(item => item.score));
    const related = highestScore ? scores.filter(item => item.score === highestScore).map(item => item.base) : [];
    const nearby = packages.filter(base => { const relative = path.relative(workspaceRoot, base); const sdkRelative = resolved.HPM_SDK_BASE && path.relative(base, resolved.HPM_SDK_BASE); return (!relative.startsWith('..') && !path.isAbsolute(relative)) || (sdkRelative && !sdkRelative.startsWith('..') && !path.isAbsolute(sdkRelative)); });
    if (related.length === 1) packageRoot = related[0];
    else if (nearby.length === 1) packageRoot = nearby[0];
    else if (packages.length === 1) packageRoot = packages[0];
    else if (packages.length > 1) errors._global = t("检测到多个 SDK 环境包，请在“环境包”中选择一个。");
  }
  const sources = {};
  for (const key of FIELDS) {
    if (key === 'HPM_SDK_TOOLCHAIN_VARIANT') continue;
    if ((pinned[key] && (!preferPackage || key === 'HPM_SDK_BASE')) || (resolved[key] && key === 'HPM_SDK_BASE')) {
      values[key] = resolved[key] || values[key]; sources[key] = pinned[key] ? 'manual' : 'workspace';
    } else values[key] = '';
  }
  const toolchainCandidates = [];
  if (packageRoot) {
    if (!values.HPM_SDK_BASE && !pinned.HPM_SDK_BASE && await sdk(path.join(packageRoot, 'hpm_sdk'))) values.HPM_SDK_BASE = slash(path.join(packageRoot, 'hpm_sdk'));
    const entries = await children(path.join(packageRoot, 'toolchains'));
    const variants = [variant, ...VARIANTS.filter(value => value !== variant)];
    for (const entry of entries) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      const base = path.join(packageRoot, 'toolchains', entry.name);
      for (const candidateVariant of variants) {
        if (await toolchain(base, candidateVariant, triplet)) { toolchainCandidates.push({ path: slash(base), variant: candidateVariant }); break; }
      }
    }
    if (!values.GNURISCV_TOOLCHAIN_PATH && (!pinned.GNURISCV_TOOLCHAIN_PATH || preferPackage)) {
      const matching = toolchainCandidates.filter(item => item.variant === variant);
      const candidates = matching.length ? matching : (strictVariant ? [] : toolchainCandidates);
      if (candidates.length === 1) { values.GNURISCV_TOOLCHAIN_PATH = candidates[0].path; values.HPM_SDK_TOOLCHAIN_VARIANT = candidates[0].variant; sources.GNURISCV_TOOLCHAIN_PATH = 'package'; }
      else if (candidates.length > 1) errors.GNURISCV_TOOLCHAIN_PATH = t("检测到多个工具链，请选择要使用的工具链目录。");
      else if (strictVariant && toolchainCandidates.length) errors.HPM_SDK_TOOLCHAIN_VARIANT = downloadHint(variant, { packaged: true });
    }
    const tools = await children(path.join(packageRoot, 'tools'));
    await Promise.all(Object.entries(TOOL_NAMES).map(async ([key, names]) => {
      if (values[key] || (pinned[key] && !preferPackage)) return;
      const prefixes = { CMAKE: /^cmake/i, NINJA: /^ninja/i, PYTHON3: /^python/i, OPENOCD: /^openocd/i };
      const candidates = [];
      for (const entry of tools) {
        if ((!entry.isDirectory() && !entry.isSymbolicLink()) || !prefixes[key].test(entry.name)) continue;
        const executable = await resolveExecutable(path.join(packageRoot, 'tools', entry.name), names, options);
        if (executable && !candidates.includes(executable)) candidates.push(executable);
      }
      if (candidates.length === 1) { values[key] = candidates[0]; sources[key] = 'package'; }
      else if (candidates.length > 1) errors[key] = t("检测到多个工具版本，请选择要使用的程序。");
    }));
  }
  // A missing item in a package can still be supplied by existing settings, the
  // inherited environment, or PATH. Ambiguous package choices are never guessed.
  if (!values.GNURISCV_TOOLCHAIN_PATH && !pinned.GNURISCV_TOOLCHAIN_PATH && !errors.GNURISCV_TOOLCHAIN_PATH) { values.GNURISCV_TOOLCHAIN_PATH = resolved.GNURISCV_TOOLCHAIN_PATH || ''; if (values.GNURISCV_TOOLCHAIN_PATH) sources.GNURISCV_TOOLCHAIN_PATH = 'fallback'; }
  for (const [key, names] of Object.entries(TOOL_NAMES)) {
    if (values[key] || errors[key] || (pinned[key] && !preferPackage)) continue;
    for (const candidate of [resolved[key], environment[key], ...names]) {
      const executable = await resolveExecutable(candidate || '', names, options);
      if (executable) { values[key] = executable; sources[key] = 'fallback'; break; }
    }
  }
  if (!values.HPM_SDK_BASE && !pinned.HPM_SDK_BASE && await sdk(environment.HPM_SDK_BASE)) values.HPM_SDK_BASE = slash(path.resolve(environment.HPM_SDK_BASE));
  values.HPM_SDK_TOOLCHAIN_VARIANT ||= 'gcc';
  return { values, errors, packages, packageRoot: slash(packageRoot), toolchainCandidates, sources, searchLimited: search.limited };
}

module.exports = { findEnvironmentPackages, discoverEnvironment };
