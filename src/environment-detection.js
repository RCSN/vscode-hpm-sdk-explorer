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

const normalize = value => process.platform === 'win32' ? path.resolve(value || '.').toLowerCase() : path.resolve(value || '.');
const unique = values => [...new Map(values.filter(Boolean).map(value => [normalize(value), path.resolve(value)])).values()];
const suffix = () => process.platform === 'win32' ? '.exe' : '';
async function isDirectory(value) { return !!value && !!(await fs.stat(value).catch(() => null))?.isDirectory(); }
async function isFile(value) { return !!value && !!(await fs.stat(value).catch(() => null))?.isFile(); }
async function isSdk(value) { return !!value && !!(await fs.stat(path.join(value, 'cmake', 'application.cmake')).catch(() => null))?.isFile(); }
async function children(value) { return fs.readdir(value, { withFileTypes: true }).catch(() => []); }
async function hasCompiler(value, variant, triplet) {
  if (!value) return false;
  const name = compilerName(variant, triplet) + suffix();
  for (const subdirectory of ['bin', path.join('local', 'bin')]) {
    if (await isFile(path.join(value, subdirectory, name))) return true;
  }
  return false;
}
function isLocalizedSdk(value) { return /^hpm_sdk_localized/i.test(path.basename(value)); }

async function localRoots() {
  if (process.platform === 'win32') {
    const drives = await new Promise(resolve => execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', '[System.IO.DriveInfo]::GetDrives() | Where-Object { $_.DriveType -eq [System.IO.DriveType]::Fixed -and $_.IsReady } | ForEach-Object { $_.RootDirectory.FullName }'], { windowsHide: true, timeout: 2000, maxBuffer: 8192 }, (_error, stdout) => resolve(String(stdout || '').split(/\r?\n/).map(line => line.trim()).filter(Boolean))));
    if (!drives.length) {
      for (const letter of 'CDEFGHIJKLMNOPQRSTUVWXYZ') {
        const root = `${letter}:\\`;
        if (await isDirectory(root)) drives.push(root);
      }
    }
    return [...new Set([os.homedir(), ...drives].filter(Boolean))];
  }
  const roots = [os.homedir(), '/opt', '/usr/local', '/mnt', '/media', '/home', '/srv', '/data', '/work', '/workspace', '/'];
  if (process.platform === 'darwin') roots.push('/Volumes');
  return [...new Set(roots.filter(Boolean))];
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

const systemSkip = name => name.startsWith('.') || /^(?:windows|program files(?: \(x86\))?|programdata|\$recycle\.bin|system volume information|node_modules|proc|sys|dev|run|snap|lib|lib32|lib64|libx32|bin|sbin|etc|usr|var|boot|lost\+found|system|library|applications|private|cores)$/i.test(name);
const commonSkip = name => systemSkip(name) || /^(?:build(?:[-_].*)?|cmakefiles|output|tmp|temp|code_build)$/i.test(name);
const packageSkip = name => commonSkip(name) || /^(?:tools|toolchains|soc|samples|boards)$/i.test(name);
const sdkSkip = name => commonSkip(name) || /^(?:tools|toolchains|soc|samples|boards|docs?|drivers|components|arch)$/i.test(name);
const toolSkip = name => commonSkip(name) || /^(?:docs?|soc|samples|boards|arch|components|drivers|hpm_sdk(?:[-_].*)?)$/i.test(name);

const toolSearchNames = {
  CMAKE: { directories: /^cmake/i, executables: ['cmake'] },
  NINJA: { directories: /^ninja/i, executables: ['ninja', 'ninja-build'] },
  PYTHON3: { directories: /^python/i, executables: ['python3', 'python'] },
  OPENOCD: { directories: /^openocd/i, executables: ['openocd'] }
};

async function findEnvironmentPackages({ hints = [], roots, maxDepth = 3, maxDirectories = 3500, timeoutMs = 4000, signal } = {}) {
  const found = new Map();
  const starts = unique(hints.flatMap(value => ancestors(value)));
  // Direct known ancestors are cheap and remain usable even when the wider search times out.
  async function inspect(value) {
    if (!/^sdk_env/i.test(path.basename(value))) return false;
    if (!await isDirectory(path.join(value, 'tools')) && !await isDirectory(path.join(value, 'toolchains'))) return false;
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
        else if (depth < maxDepth && !packageSkip(entry.name)) queue.push({ value: next, depth: depth + 1 });
      }
    }));
  }
  return { packages: [...found.values()].sort((a, b) => a.localeCompare(b)), limited: queue.length > 0, scanned };
}

async function findEnvironmentTools({ roots, maxDepth = 5, maxDirectories = 20000, timeoutMs = 8000, signal } = {}) {
  const found = { CMAKE: [], NINJA: [], PYTHON3: [], OPENOCD: [] };
  const searchRoots = [...new Set((roots === undefined ? await localRoots() : roots).filter(Boolean))];
  const queue = searchRoots.map(value => ({ value, depth: 0 }));
  const visited = new Set();
  const deadline = Date.now() + timeoutMs;
  let scanned = 0;
  const record = (key, value) => {
    const normalized = normalize(value);
    if (!found[key].some(item => normalize(item) === normalized)) found[key].push(slash(path.resolve(value)));
  };
  while (queue.length && scanned < maxDirectories && Date.now() < deadline && !signal?.aborted) {
    const batch = queue.splice(0, 16).filter(item => {
      const key = normalize(item.value);
      if (visited.has(key)) return false;
      visited.add(key); return true;
    });
    await Promise.all(batch.map(async ({ value, depth }) => {
      scanned++;
      const entries = await children(value);
      for (const entry of entries) {
        if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
        const next = path.join(value, entry.name);
        for (const [key, matcher] of Object.entries(toolSearchNames)) {
          if (!matcher.directories.test(entry.name)) continue;
          for (const base of [next, path.join(next, 'bin'), path.join(next, 'local'), path.join(next, 'local', 'bin')]) {
            let matched = '';
            for (const name of matcher.executables) {
              const filename = path.join(base, name + suffix());
              if (await isFile(filename)) { matched = filename; break; }
            }
            if (matched) { record(key, matched); break; }
          }
        }
        if (depth >= maxDepth || toolSkip(entry.name)) continue;
        queue.push({ value: next, depth: depth + 1 });
      }
    }));
  }
  return { tools: found, limited: queue.length > 0, scanned };
}

async function findToolchains({ roots, maxDepth = 6, maxDirectories = 20000, timeoutMs = 10000, triplet = 'riscv32-unknown-elf', signal } = {}) {
  const searchRoots = [...new Set((roots === undefined ? await localRoots() : roots).filter(Boolean))];
  const queue = searchRoots.map(value => ({ value, depth: 0 }));
  const found = new Map();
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
      const entries = await children(value);
      const looksLikeToolchain = entries.some(entry => entry.isDirectory() && (entry.name.toLowerCase() === 'bin' || entry.name.toLowerCase() === 'local'));
      if (looksLikeToolchain) {
        const variants = [];
        for (const variant of VARIANTS) if (await hasCompiler(value, variant, triplet)) variants.push(variant);
        if (variants.includes('nds-gcc') || variants.includes('nds-llvm')) {
          const alias = variants.indexOf('gcc');
          if (alias >= 0) variants.splice(alias, 1);
        }
        if (variants.length) {
          found.set(normalize(value), { root: slash(path.resolve(value)), variants });
          return;
        }
      }
      if (depth >= maxDepth) return;
      for (const entry of entries) {
        if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
        if (toolSkip(entry.name)) continue;
        queue.push({ value: path.join(value, entry.name), depth: depth + 1 });
      }
    }));
  }
  return { toolchains: [...found.values()].sort((a, b) => a.root.localeCompare(b.root)), limited: queue.length > 0, scanned };
}

async function findSdkRoots({ hints = [], roots, maxDepth = 6, maxDirectories = 20000, timeoutMs = 12000, signal } = {}) {
  const found = new Map();
  const localized = new Map();
  const record = value => {
    const target = isLocalizedSdk(value) ? localized : found;
    const key = normalize(value);
    if (!target.has(key)) target.set(key, slash(path.resolve(value)));
  };
  for (const hint of hints.filter(Boolean)) if (await isSdk(hint)) record(hint);
  const searchRoots = [...new Set((roots === undefined ? await localRoots() : roots).filter(Boolean))];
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
      if (await isSdk(value)) { record(value); return; }
      if (depth >= maxDepth) return;
      const entries = await children(value);
      for (const entry of entries) {
        if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
        if (sdkSkip(entry.name)) continue;
        queue.push({ value: path.join(value, entry.name), depth: depth + 1 });
      }
    }));
  }
  const scoreSdk = value => {
    const lower = value.toLowerCase();
    const base = path.basename(lower);
    let score = base === 'hpm_sdk' || base === 'hpm-sdk' ? 30 : base.startsWith('hpm') ? 5 : 0;
    score -= value.split(/[\\/]/).filter(Boolean).length;
    return score;
  };
  const sortList = list => [...list.values()].sort((a, b) => scoreSdk(b) - scoreSdk(a) || a.localeCompare(b));
  return { sdks: sortList(found), localized: sortList(localized), limited: queue.length > 0, scanned };
}

function scoreToolCandidate(key, value) {
  const lower = value.toLowerCase().replace(/\\/g, '/');
  const base = path.basename(lower);
  const depth = lower.split('/').filter(Boolean).length;
  let score = 0;
  const primary = toolSearchNames[key]?.executables?.[0] || '';
  if (base === primary) score += 3;
  if (key === 'PYTHON3') {
    if (/^\/(?:usr|usr\/local)\/bin\/python3(?:\.\d+)?$/.test(lower) || /\/opt\/homebrew\/bin\/python3/.test(lower)) score += 20;
    if (/hpm[-_]sdk[-_]tools|hpm_toolchain|toolchains|python/i.test(lower)) score -= 2;
  }
  if (/\/bin\//.test(lower)) score += 2;
  score -= depth;
  return score;
}

function sortToolCandidates(key, candidates) {
  return [...new Set(candidates)].sort((a, b) => scoreToolCandidate(key, b) - scoreToolCandidate(key, a) || a.length - b.length || a.localeCompare(b));
}

function platformToolCandidates(key) {
  if (process.platform === 'win32') return [];
  const names = { CMAKE: ['cmake'], NINJA: ['ninja'], PYTHON3: ['python3'], OPENOCD: ['openocd'] }[key] || [];
  const directories = ['/usr/bin', '/usr/local/bin', '/opt/homebrew/bin', path.join(os.homedir(), '.local', 'bin')];
  return directories.flatMap(directory => names.map(name => path.join(directory, name)));
}

function pythonHasYaml(executable) {
  return new Promise(resolve => {
    try {
      execFile(executable, ['-c', 'import yaml'], { windowsHide: true, timeout: 2500 }, error => resolve(!error));
    } catch {
      // Windows can throw synchronously for an invalid executable discovered on disk.
      resolve(false);
    }
  });
}

function scoreToolchain(root, variant) {
  const lower = root.toLowerCase().replace(/\\/g, '/');
  let score = 0;
  if (variant === 'gcc') {
    if (/riscv-gnu-toolchain|rv32imac|zicsr|zifencei|hpmicro|hpm[-_]?gcc/.test(lower)) score += 8;
    else if (/gcc/.test(lower)) score += 2;
    if (/andes|nds32le|terapines|\/zcc/.test(lower)) score -= 8;
  } else if (variant === 'nds-gcc' || variant === 'nds-llvm') {
    if (/andes|nds32le|nds32|andestech/.test(lower)) score += 8;
    if (/nds32le-elf-newlib/.test(lower)) score += 2;
  } else if (variant === 'zcc') {
    if (/zcc|terapines/.test(lower)) score += 8;
  }
  score -= lower.split('/').filter(Boolean).length;
  return score;
}

function chooseToolchainCandidate(candidates, { preferred, lockVariant = false } = {}) {
  const entries = [];
  for (const item of candidates) {
    const variants = item.variants || [];
    let variant = variants.includes(preferred) ? preferred : (!lockVariant && variants.length ? variants[0] : '');
    if (!variant) continue;
    entries.push({ root: item.root, variant, score: scoreToolchain(item.root, variant) + (variant === preferred ? 3 : 0) });
  }
  entries.sort((a, b) => b.score - a.score || a.root.length - b.root.length || a.root.localeCompare(b.root));
  return entries[0] || null;
}

async function discoverEnvironment({ fallback = {}, pinned = {}, workspaceRoot = process.cwd(), environment = process.env, triplet = 'riscv32-unknown-elf', hints = [], roots, packages: knownPackages, packageRoot = '', preferPackage = false, strictVariant = false, signal, systemToolCandidates = platformToolCandidates } = {}) {
  const values = Object.fromEntries(FIELDS.map(key => [key, String(fallback[key] || '')]));
  const errors = {};
  const resolved = {};
  const packagesProvided = knownPackages !== undefined;
  let variant = values.HPM_SDK_TOOLCHAIN_VARIANT || 'gcc';
  const options = { workspaceRoot, environment };
  const validSdk = await isSdk(values.HPM_SDK_BASE);
  if (validSdk) resolved.HPM_SDK_BASE = slash(path.resolve(values.HPM_SDK_BASE));
  let workspaceSdk = '';
  if (!resolved.HPM_SDK_BASE && !pinned.HPM_SDK_BASE && !packagesProvided) {
    const nearby = await findSdkRoots({ roots: [workspaceRoot], maxDepth: 3, maxDirectories: 800, timeoutMs: 1500, signal });
    workspaceSdk = (nearby.sdks.length ? nearby.sdks : nearby.localized)[0] || '';
  }
  let selectedToolchain = await inspectToolchain(values.GNURISCV_TOOLCHAIN_PATH, { preferred: variant, triplet, workspaceRoot, environment, strict: strictVariant });
  if (!selectedToolchain.variant && strictVariant) {
    const found = await findToolchainForVariant(variant, { values, workspaceRoot, environment, triplet });
    if (found) selectedToolchain = found;
  }
  if (selectedToolchain.variant) { resolved.GNURISCV_TOOLCHAIN_PATH = slash(selectedToolchain.root); variant = selectedToolchain.variant; values.HPM_SDK_TOOLCHAIN_VARIANT = variant; }
  else if (strictVariant && selectedToolchain.candidates.length) errors.HPM_SDK_TOOLCHAIN_VARIANT = selectedToolchain.error;
  await Promise.all(Object.entries(TOOL_NAMES).map(async ([key, names]) => { resolved[key] = await resolveExecutable(values[key], names, options); }));
  let search = packagesProvided ? { packages: knownPackages, limited: false } : await findEnvironmentPackages({ hints: [...hints, workspaceRoot, ...Object.values(resolved).filter(Boolean)], roots, signal });
  let packages = search.packages;
  if (!packagesProvided && !packages.length && !signal?.aborted) {
    const allRoots = roots === undefined ? await localRoots() : roots;
    const wider = await findEnvironmentPackages({ hints: [...hints, workspaceRoot, ...Object.values(resolved).filter(Boolean)], roots: allRoots, maxDepth: 6, maxDirectories: 20000, timeoutMs: 9000, signal });
    if (wider.packages.length) { search = wider; packages = wider.packages; }
  }
  if (packageRoot && !packages.some(value => normalize(value) === normalize(packageRoot))) {
    // A user may browse to a package beyond the bounded automatic search.
    if (/^sdk_env/i.test(path.basename(packageRoot)) && (await isDirectory(path.join(packageRoot, 'tools')) || await isDirectory(path.join(packageRoot, 'toolchains')))) packages.push(slash(path.resolve(packageRoot)));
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
    if (!values.HPM_SDK_BASE && !pinned.HPM_SDK_BASE && await isSdk(path.join(packageRoot, 'hpm_sdk'))) values.HPM_SDK_BASE = slash(path.join(packageRoot, 'hpm_sdk'));
    const entries = await children(path.join(packageRoot, 'toolchains'));
    const variants = [variant, ...VARIANTS.filter(value => value !== variant)];
    for (const entry of entries) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      const base = path.join(packageRoot, 'toolchains', entry.name);
      for (const candidateVariant of variants) {
        if (await hasCompiler(base, candidateVariant, triplet)) { toolchainCandidates.push({ path: slash(base), variant: candidateVariant }); break; }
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
  if (!values.HPM_SDK_BASE && !pinned.HPM_SDK_BASE && await isSdk(environment.HPM_SDK_BASE)) values.HPM_SDK_BASE = slash(path.resolve(environment.HPM_SDK_BASE));
  if (!values.HPM_SDK_BASE && !pinned.HPM_SDK_BASE && workspaceSdk) { values.HPM_SDK_BASE = workspaceSdk; sources.HPM_SDK_BASE = 'discovered'; }
  if (!values.HPM_SDK_BASE && !pinned.HPM_SDK_BASE && !packagesProvided) {
    const allRoots = roots === undefined ? await localRoots() : roots;
    const found = await findSdkRoots({ hints: [...hints, workspaceRoot, ...Object.values(values).filter(Boolean), ...Object.values(resolved).filter(Boolean)], roots: allRoots, maxDepth: 6, maxDirectories: 20000, timeoutMs: 12000, signal });
    const list = found.sdks.length ? found.sdks : found.localized;
    if (list.length) { values.HPM_SDK_BASE = list[0]; sources.HPM_SDK_BASE = 'discovered'; }
  }
  const missingTools = Object.keys(TOOL_NAMES).filter(key => !values[key] && !errors[key] && (!pinned[key] || preferPackage));
  if (missingTools.length && !packagesProvided) {
    for (const key of [...missingTools]) {
      if (pinned[key]) continue;
      for (const candidate of systemToolCandidates(key)) {
        if (!await isFile(candidate)) continue;
        if (key === 'PYTHON3' && !await pythonHasYaml(candidate)) continue;
        values[key] = slash(candidate);
        sources[key] = 'discovered';
        missingTools.splice(missingTools.indexOf(key), 1);
        break;
      }
    }
    if (missingTools.length) {
      const allRoots = roots === undefined ? await localRoots() : roots;
      const scanned = await findEnvironmentTools({ roots: allRoots, maxDepth: 5, maxDirectories: 20000, timeoutMs: 8000, signal });
      for (const key of missingTools) {
        const candidates = sortToolCandidates(key, scanned.tools[key] || []);
        if (!candidates.length) continue;
        if (key === 'PYTHON3') {
          let selected = '';
          for (const candidate of candidates) if (await pythonHasYaml(candidate)) { selected = candidate; break; }
          if (!selected) selected = candidates[0];
          values[key] = selected;
        } else values[key] = candidates[0];
        sources[key] = 'discovered';
      }
    }
  }
  if (!values.GNURISCV_TOOLCHAIN_PATH && !pinned.GNURISCV_TOOLCHAIN_PATH && !errors.GNURISCV_TOOLCHAIN_PATH && !errors.HPM_SDK_TOOLCHAIN_VARIANT && !packagesProvided) {
    const allRoots = roots === undefined ? await localRoots() : roots;
    const scanned = await findToolchains({ roots: allRoots, maxDepth: 6, maxDirectories: 20000, timeoutMs: 10000, triplet, signal });
    const chosen = chooseToolchainCandidate(scanned.toolchains, { preferred: variant, lockVariant: !!pinned.HPM_SDK_TOOLCHAIN_VARIANT || strictVariant });
    if (chosen) {
      values.GNURISCV_TOOLCHAIN_PATH = chosen.root;
      values.HPM_SDK_TOOLCHAIN_VARIANT = chosen.variant;
      sources.GNURISCV_TOOLCHAIN_PATH = 'discovered';
      sources.HPM_SDK_TOOLCHAIN_VARIANT = 'discovered';
    }
  }
  values.HPM_SDK_TOOLCHAIN_VARIANT ||= 'gcc';
  return { values, errors, packages, packageRoot: slash(packageRoot), toolchainCandidates, sources, searchLimited: search.limited };
}

module.exports = { findEnvironmentPackages, findEnvironmentTools, findToolchains, findSdkRoots, discoverEnvironment };
