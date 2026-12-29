'use strict';

const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { expandPath } = require('./configuration');
const { compilerName, inspectToolchain, VARIANTS } = require('./toolchains');

const SKIP_DIRECTORIES = new Set([
  'node_modules', '.git', '.hg', '.svn', '.cache', '.vscode', '__pycache__',
  'proc', 'sys', 'dev', 'run', 'snap'
]);
const SYSTEM_ROOTS = new Set([
  '/', '/home', '/mnt', '/media', '/Users', '/tmp', '/var', '/usr', '/etc', '/opt', '/proc', '/sys', '/dev', '/run', '/boot', '/snap'
]);
const MAX_DEPTH = 2;
const MAX_VISITED = 600;
const MAX_CHILDREN = 200;

const suffixFor = platform => platform === 'win32' ? '.exe' : '';
const pathKey = value => process.platform === 'win32' ? path.resolve(value).toLowerCase() : path.resolve(value);

function expand(value, workspaceRoot, environment) {
  const text = expandPath(String(value || '').trim().replace(/^"(.*)"$/, '$1'), workspaceRoot, environment || process.env);
  return text ? path.resolve(workspaceRoot, text) : '';
}

function normalizeRoot(value, workspaceRoot, environment) {
  let root = expand(value, workspaceRoot, environment);
  if (!root) return '';
  if (path.basename(root).toLowerCase() === 'bin') root = path.dirname(root);
  return root;
}

function isSystemPath(value, { forScan = false } = {}) {
  const normalized = path.resolve(value);
  if (process.platform === 'win32') {
    const root = path.parse(normalized).root;
    const lower = normalized.toLowerCase();
    if (lower === root.toLowerCase()) return true;
    const env = process.env;
    const bases = [env.SystemRoot, path.join(root, 'Windows')];
    if (forScan) bases.push(env.ProgramFiles, env['ProgramFiles(x86)'], env.ProgramData, path.join(root, 'Program Files'), path.join(root, 'Program Files (x86)'), path.join(root, 'ProgramData'));
    const separator = path.sep;
    return bases.filter(Boolean).map(item => path.resolve(item).toLowerCase())
      .some(base => lower === base || lower.startsWith(`${base}${separator}`));
  }
  return ['/usr', '/bin', '/sbin', '/lib', '/lib64', '/etc', '/var', '/snap'].some(prefix => normalized === prefix || normalized.startsWith(`${prefix}/`));
}

function isSafeScanRoot(value) {
  if (!value) return false;
  const normalized = path.resolve(value);
  const windows = process.platform === 'win32';
  const key = windows ? normalized.toLowerCase() : normalized;
  const temp = path.resolve(os.tmpdir());
  const rootDirectory = path.parse(normalized).root;
  if (key === (windows ? temp.toLowerCase() : temp) || key === (windows ? rootDirectory.toLowerCase() : rootDirectory)) return false;
  if (!windows && SYSTEM_ROOTS.has(normalized)) return false;
  const home = path.resolve(os.homedir());
  if (key === (windows ? home.toLowerCase() : home)) return false;
  return true;
}

async function compilerIn(root, variant, triplet, platform) {
  const compiler = path.join(root, 'bin', compilerName(variant, triplet) + suffixFor(platform));
  return (await fs.stat(compiler).catch(() => null))?.isFile() ? compiler : '';
}

async function acceptsVariant(root, variant, triplet, platform) {
  if (!await compilerIn(root, variant, triplet, platform)) return false;
  // Some Andes releases ship a riscv32-unknown-elf-gcc alias; that directory is
  // still an Andes toolchain and must not be selected as a plain GCC toolchain.
  if (variant === 'gcc' && (await compilerIn(root, 'nds-gcc', triplet, platform) || await compilerIn(root, 'nds-llvm', triplet, platform))) return false;
  return true;
}

async function scoreCandidate(root, variant, triplet, platform, context) {
  let score = 0;
  const lower = root.toLowerCase().replace(/\\/g, '/');
  const base = path.basename(root).toLowerCase();
  if (variant === 'gcc') {
    if (/riscv-gnu-toolchain|rv32imac|zicsr|zifencei|hpmicro|hpm[-_]?gcc/.test(lower)) score += 6;
    else if (/gcc/.test(base)) score += 3;
    if (/andes|nds32le|terapines|\/zcc/.test(lower)) score -= 8;
    if (await compilerIn(root, 'nds-gcc', triplet, platform) || await compilerIn(root, 'nds-llvm', triplet, platform)) score -= 6;
    if (await compilerIn(root, 'zcc', triplet, platform)) score -= 3;
  } else if (variant === 'nds-gcc' || variant === 'nds-llvm') {
    if (/andes|nds32le|nds32|andestech/.test(lower)) score += 6;
    if (await compilerIn(root, variant === 'nds-gcc' ? 'nds-llvm' : 'nds-gcc', triplet, platform)) score += 2;
    if (await compilerIn(root, 'zcc', triplet, platform)) score -= 3;
  } else if (variant === 'zcc') {
    if (/zcc|terapines/.test(lower)) score += 6;
    if (await compilerIn(root, 'gcc', triplet, platform) || await compilerIn(root, 'nds-gcc', triplet, platform) || await compilerIn(root, 'nds-llvm', triplet, platform)) score -= 4;
  }
  if (context.fromPath.has(pathKey(root))) score += 4;
  if (context.currentParent && pathKey(path.dirname(root)) === context.currentParent) score += 2;
  return score;
}

async function scanRoot(root, { variant, triplet, platform, visited }) {
  const matches = [];
  const queue = [{ directory: root, depth: 0 }];
  while (queue.length) {
    const { directory, depth } = queue.shift();
    const key = pathKey(directory);
    if (visited.has(key)) continue;
    visited.add(key);
    if (visited.size > MAX_VISITED) break;
    if (await acceptsVariant(directory, variant, triplet, platform)) matches.push(directory);
    if (depth >= MAX_DEPTH) continue;
    const entries = await fs.readdir(directory, { withFileTypes: true }).catch(() => []);
    let count = 0;
    for (const entry of entries) {
      if (count >= MAX_CHILDREN) break;
      if (!entry.isDirectory()) continue;
      if (entry.name.startsWith('.') || SKIP_DIRECTORIES.has(entry.name.toLowerCase())) continue;
      queue.push({ directory: path.join(directory, entry.name), depth: depth + 1 });
      count += 1;
    }
  }
  return matches;
}

async function chooseBest(roots, { variant, triplet, platform, fromPath, currentParent }) {
  const unique = [...new Map(roots.map(root => [pathKey(root), root])).values()];
  if (!unique.length) return '';
  const context = { fromPath, currentParent };
  const scored = [];
  for (const root of unique) scored.push({ root, score: await scoreCandidate(root, variant, triplet, platform, context) });
  scored.sort((a, b) => b.score - a.score || a.root.length - b.root.length || a.root.localeCompare(b.root));
  return scored[0].root;
}

function environmentPathEntries(environment, workspaceRoot) {
  const entry = Object.entries(environment || {}).find(([name]) => name.toUpperCase() === 'PATH');
  const raw = String(entry?.[1] || '');
  if (!raw) return [];
  return expandPath(raw, workspaceRoot, environment || process.env)
    .split(path.delimiter)
    .map(item => item.trim().replace(/^"(.*)"$/, '$1'))
    .filter(item => item && path.isAbsolute(item) && !item.includes('${') && !isSystemPath(item));
}

function toolRootFromValue(value, workspaceRoot, environment, stat) {
  let directory = expand(value, workspaceRoot, environment);
  if (!directory) return '';
  if (stat?.isFile()) directory = path.dirname(directory);
  for (let index = 0; index < 3; index++) {
    const base = path.basename(directory).toLowerCase();
    if (base === 'bin' || base === 'local' || base === 'sbin') directory = path.dirname(directory);
    else break;
  }
  return directory;
}

async function findToolchainForVariant(variant, {
  values = {}, workspaceRoot = process.cwd(), environment = process.env, triplet = 'riscv32-unknown-elf',
  platform = process.platform
} = {}) {
  if (!VARIANTS.includes(variant)) return null;
  const currentRoot = normalizeRoot(values.GNURISCV_TOOLCHAIN_PATH, workspaceRoot, environment);
  const currentParent = currentRoot ? pathKey(path.dirname(currentRoot)) : '';
  const fromPath = new Set();
  const options = { variant, triplet, platform, fromPath, currentParent };

  // 1. Toolchains already referenced by PATH (the CMake environment usually
  // lists every toolchain the workspace has used).
  const direct = [];
  for (const entry of environmentPathEntries(environment, workspaceRoot)) {
    const resolved = path.resolve(entry);
    if (await acceptsVariant(resolved, variant, triplet, platform)) { direct.push(resolved); fromPath.add(pathKey(resolved)); continue; }
    if (path.basename(resolved).toLowerCase() === 'bin') {
      const parent = path.dirname(resolved);
      if (await acceptsVariant(parent, variant, triplet, platform)) { direct.push(parent); fromPath.add(pathKey(parent)); }
    }
  }
  let root = await chooseBest(direct, options);
  if (root) {
    const toolchain = await inspectToolchain(root, { preferred: variant, triplet, workspaceRoot, environment, strict: true });
    if (toolchain.variant === variant) return { ...toolchain, autoSelected: true };
  }

  const visited = new Set();
  const scanCandidates = async roots => {
    const matches = [];
    for (const item of roots) if (item && isSafeScanRoot(item)) matches.push(...await scanRoot(item, { variant, triplet, platform, visited }));
    return matches;
  };

  // 2. Siblings of the currently configured toolchain (for example zcc/ next to gcc/).
  if (currentRoot) {
    const found = await scanCandidates([path.dirname(currentRoot)]);
    root = await chooseBest(found, options);
    if (root) {
      const toolchain = await inspectToolchain(root, { preferred: variant, triplet, workspaceRoot, environment, strict: true });
      if (toolchain.variant === variant) return { ...toolchain, autoSelected: true };
    }
  }

  // 3. Directories next to the configured CMake / Ninja / OpenOCD tools.
  const toolParents = [];
  for (const field of ['CMAKE', 'NINJA', 'OPENOCD', 'PYTHON3']) {
    const raw = expand(values[field], workspaceRoot, environment);
    if (!raw) continue;
    const stat = await fs.stat(raw).catch(() => null);
    if (!stat) continue;
    const directory = toolRootFromValue(values[field], workspaceRoot, environment, stat);
    const parent = directory ? path.dirname(directory) : '';
    if (parent && !isSystemPath(parent, { forScan: true })) toolParents.push(parent);
  }
  {
    const found = await scanCandidates(toolParents);
    root = await chooseBest(found, options);
    if (root) {
      const toolchain = await inspectToolchain(root, { preferred: variant, triplet, workspaceRoot, environment, strict: true });
      if (toolchain.variant === variant) return { ...toolchain, autoSelected: true };
    }
  }

  // 4. Tool directories beside the workspace or SDK.
  const nearby = [path.dirname(path.resolve(workspaceRoot))];
  if (values.HPM_SDK_BASE) nearby.push(path.dirname(expand(values.HPM_SDK_BASE, workspaceRoot, environment)));
  {
    const found = await scanCandidates(nearby);
    root = await chooseBest(found, options);
    if (root) {
      const toolchain = await inspectToolchain(root, { preferred: variant, triplet, workspaceRoot, environment, strict: true });
      if (toolchain.variant === variant) return { ...toolchain, autoSelected: true };
    }
  }
  return null;
}

module.exports = { findToolchainForVariant };
