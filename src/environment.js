'use strict';

const { t } = require('./i18n');

const fs = require('node:fs/promises');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { expandPath, cleanArguments, sdkEnvironment } = require('./configuration');
const { slash, readText } = require('./catalog');
const { VARIANTS, compilerName, inspectToolchain } = require('./toolchains');
const { findToolchainForVariant } = require('./toolchain-search');
const { repairSharedLibraries, parseLoadingError } = require('./linux-deps');

const FIELDS = ['HPM_SDK_BASE', 'GNURISCV_TOOLCHAIN_PATH', 'CMAKE', 'NINJA', 'OPENOCD', 'PYTHON3', 'HPM_SDK_TOOLCHAIN_VARIANT'];
const PLUGIN_KEYS = ['sdkPath', 'pythonPath', 'openocdPath'];
const TOOL_NAMES = { CMAKE: ['cmake'], NINJA: ['ninja', 'ninja-build'], OPENOCD: ['openocd'], PYTHON3: ['python3', 'python'] };

function mergeEnvironment(...sources) {
  const result = {};
  for (const source of sources) for (const [key, value] of Object.entries(source || {})) result[process.platform === 'win32' ? key.toUpperCase() : key] = value;
  return result;
}

function pathValue(value, workspaceRoot, environment) {
  const expanded = expandPath(String(value || '').trim().replace(/^"(.*)"$/, '$1'), workspaceRoot, environment);
  if (!expanded) return '';
  return path.resolve(workspaceRoot, expanded);
}

async function isFile(filename) { return !!(await fs.stat(filename).catch(() => null))?.isFile(); }
async function isDirectory(filename) { return !!(await fs.stat(filename).catch(() => null))?.isDirectory(); }

async function resolveExecutable(value, names, { workspaceRoot = process.cwd(), environment = process.env } = {}) {
  const input = expandPath(String(value || '').trim().replace(/^"(.*)"$/, '$1'), workspaceRoot, environment);
  if (!input) return '';
  const suffix = process.platform === 'win32' ? '.exe' : '';
  const candidate = path.resolve(workspaceRoot, input);
  if (await isFile(candidate)) return slash(candidate);
  if (await isDirectory(candidate)) {
    for (const name of names) for (const directory of [candidate, path.join(candidate, 'bin'), path.join(candidate, 'local', 'bin')]) {
      const filename = path.join(directory, name + suffix);
      if (await isFile(filename)) return slash(filename);
    }
    return '';
  }
  if (/[\\/]/.test(input) || path.isAbsolute(input)) return '';
  const envPath = Object.entries(environment).find(([name]) => name.toUpperCase() === 'PATH')?.[1] || '';
  for (const directory of expandPath(envPath, workspaceRoot, process.env).split(path.delimiter).filter(Boolean)) {
    for (const name of [...new Set([input, ...(names.includes(input) ? names : [])])]) {
      const filename = path.join(directory.replace(/^"(.*)"$/, '$1'), name.endsWith(suffix) && suffix ? name : name + suffix);
      if (await isFile(filename)) return slash(path.resolve(filename));
    }
  }
  return '';
}

function runTool(executable, args) {
  return new Promise((resolve, reject) => execFile(executable, args, { windowsHide: true, timeout: 7000, maxBuffer: 1024 * 1024 }, (error, stdout, stderr) => {
    if (error) reject(new Error(stderr.trim().slice(-250) || error.message));
    else resolve((stdout || stderr).trim());
  }));
}

async function validateEnvironment(draft, {
  workspaceRoot = process.cwd(), environment = process.env, triplet = 'riscv32-unknown-elf', execute = true,
  platform = process.platform, repairLibraries = repairSharedLibraries, strictVariant = false
} = {}) {
  const values = Object.fromEntries(FIELDS.map(key => [key, String(draft?.[key] || '').trim()]));
  const errors = {};
  const versions = {};
  values.HPM_SDK_BASE = pathValue(values.HPM_SDK_BASE, workspaceRoot, environment);
  values.GNURISCV_TOOLCHAIN_PATH = pathValue(values.GNURISCV_TOOLCHAIN_PATH, workspaceRoot, environment);
  values.HPM_SDK_TOOLCHAIN_VARIANT ||= 'gcc';
  if (!values.HPM_SDK_BASE || !await isFile(path.join(values.HPM_SDK_BASE, 'cmake', 'application.cmake'))) errors.HPM_SDK_BASE = t("请选择包含 cmake/application.cmake 的 SDK 根目录。");
  let toolchain = await inspectToolchain(values.GNURISCV_TOOLCHAIN_PATH, { preferred: values.HPM_SDK_TOOLCHAIN_VARIANT, triplet, workspaceRoot, environment, strict: strictVariant });
  if (!toolchain.variant && strictVariant) {
    const found = await findToolchainForVariant(values.HPM_SDK_TOOLCHAIN_VARIANT, { values, workspaceRoot, environment, triplet, platform });
    if (found) toolchain = found;
  }
  if (toolchain.variant) { values.GNURISCV_TOOLCHAIN_PATH = toolchain.autoSelected ? slash(toolchain.root) : toolchain.root; values.HPM_SDK_TOOLCHAIN_VARIANT = toolchain.variant; }
  else if (toolchain.candidates.length) errors.HPM_SDK_TOOLCHAIN_VARIANT = toolchain.error;
  else errors.GNURISCV_TOOLCHAIN_PATH = toolchain.error;
  const compiler = toolchain.compiler;
  if (!VARIANTS.includes(values.HPM_SDK_TOOLCHAIN_VARIANT)) errors.HPM_SDK_TOOLCHAIN_VARIANT = t("请选择 GCC、ZCC 或 Andes 工具链类型。");
  await Promise.all(Object.entries(TOOL_NAMES).map(async ([key, names]) => {
    const resolved = await resolveExecutable(values[key], names, { workspaceRoot, environment });
    if (!resolved) errors[key] = t("找不到 {0} 可执行文件，请选择程序或所在目录。", key);
    else values[key] = resolved;
  }));
  if (!errors.HPM_SDK_BASE && !errors.HPM_SDK_TOOLCHAIN_VARIANT) {
    const toolchain = await readText(path.join(values.HPM_SDK_BASE, 'cmake', 'toolchain.cmake'));
    if (toolchain && !toolchain.includes(`STREQUAL "${values.HPM_SDK_TOOLCHAIN_VARIANT}"`)) errors.HPM_SDK_TOOLCHAIN_VARIANT = t("当前 SDK 不支持所选工具链类型。");
  }
  const toolKeys = ['CMAKE', 'NINJA', 'PYTHON3', 'OPENOCD', 'GNURISCV_TOOLCHAIN_PATH'];
  const executableOf = key => key === 'GNURISCV_TOOLCHAIN_PATH' ? compiler : values[key];
  const verify = async keys => {
    await Promise.all(keys.filter(key => !errors[key] && (key !== 'GNURISCV_TOOLCHAIN_PATH' || !!compiler)).map(async key => {
      try {
        const executable = executableOf(key);
        const args = key === 'PYTHON3' ? ['-c', 'import sys, yaml; print("Python " + sys.version.split()[0] + " / PyYAML " + yaml.__version__)'] : ['--version'];
        const output = await runTool(executable, args);
        if (key === 'CMAKE' && !/cmake version/i.test(output)) throw new Error(t("所选程序不是 CMake。"));
        if (key === 'NINJA' && !/^\d+\.\d+/.test(output)) throw new Error(t("所选程序不是 Ninja。"));
        if (key === 'OPENOCD' && !/open on-chip debugger|openocd/i.test(output)) throw new Error(t("所选程序不是 OpenOCD。"));
        if (key === 'PYTHON3' && !/^Python 3\./.test(output)) throw new Error(t("Python 或 PyYAML 不可用。"));
        versions[key] = output.split(/\r?\n/)[0].slice(0, 180);
      } catch (error) { errors[key] = key === 'PYTHON3' ? t("Python 检查失败，请安装 PyYAML：{0}", error.message) : t("无法运行所选工具：{0}", error.message); }
    }));
  };
  if (execute) {
    await verify(toolKeys);
    // A bundled Linux tool may fail to start because a system library is
    // missing. Try fetching it into the tool directory before reporting errors.
    const broken = platform === 'linux'
      ? toolKeys.filter(key => errors[key] && /error while loading shared libraries/i.test(errors[key])) : [];
    if (broken.length) {
      for (const key of broken) {
        const executable = executableOf(key);
        if (!executable) continue;
        let repair = { repaired: false, libraries: [], unresolved: [], packages: {} };
        const libraries = parseLoadingError(errors[key]);
        try { repair = await repairLibraries(executable, { platform, libraries }); } catch { /* Fall back to the original error below. */ }
        if (repair.repaired) {
          if (key === 'GNURISCV_TOOLCHAIN_PATH') {
            const cxx = `${executable}++`;
            if (await isFile(cxx)) {
              const hint = repair.libraries?.length ? repair.libraries : libraries;
              try { await repairLibraries(cxx, { platform, libraries: hint }); } catch { /* The C compiler already works. */ }
            }
          }
          delete errors[key]; continue;
        }
        const missing = repair.unresolved?.length ? repair.unresolved : (repair.libraries?.length ? repair.libraries : parseLoadingError(errors[key]));
        const packages = [...new Set(missing.map(name => repair.packages?.[name]).filter(Boolean))];
        if (missing.length) {
          const hint = packages.length
            ? t("缺少系统库：{0}。Ubuntu/Debian 可执行：sudo apt install {1}", missing.join('、'), packages.join(' '))
            : t("缺少系统库：{0}。", missing.join('、'));
          errors[key] = `${errors[key]}\n${hint}`;
        }
      }
      await verify(broken.filter(key => !errors[key]));
    }
  }
  return { valid: !Object.keys(errors).length, values, errors, versions, toolchain };
}

function composePath(directories, base) {
  const pieces = String(base || '${env:PATH}').split(process.platform === 'win32' ? ';' : /:(?![^{}]*})/);
  const unique = new Map();
  for (const value of [...directories, ...pieces].filter(Boolean)) {
    const key = process.platform === 'win32' ? slash(value).toLowerCase() : value;
    if (!unique.has(key)) unique.set(key, slash(value));
  }
  return [...unique.values()].join(path.delimiter);
}

function createEnvironmentPlan(values, current = {}, { projectRoot = '' } = {}) {
  const settings = { ...(current.configureSettings || {}) };
  Object.assign(settings, { CMAKE_MAKE_PROGRAM: values.NINJA, python_exec: values.PYTHON3, PYTHON_EXECUTABLE: values.PYTHON3 });
  const { environment: common, configureEnvironment: configure } = sdkEnvironment(current);
  const pathKey = object => Object.keys(object).find(key => key.toUpperCase() === 'PATH');
  const base = configure[pathKey(configure)] || common[pathKey(common)] || '${env:PATH}';
  for (const key of [pathKey(common), pathKey(configure)]) { if (key) { delete common[key]; delete configure[key]; } }
  const bindings = {
    HPM_SDK_BASE: slash(values.HPM_SDK_BASE), GNURISCV_TOOLCHAIN_PATH: slash(values.GNURISCV_TOOLCHAIN_PATH),
    HPM_SDK_TOOLCHAIN_VARIANT: values.HPM_SDK_TOOLCHAIN_VARIANT, CMAKE: values.CMAKE, NINJA: values.NINJA, PYTHON3: values.PYTHON3
  };
  if (values.OPENOCD) Object.assign(bindings, { OPENOCD: values.OPENOCD, OPENOCD_SCRIPTS: slash(path.join(values.HPM_SDK_BASE, 'boards', 'openocd')) });
  else { delete common.OPENOCD; delete configure.OPENOCD; delete common.OPENOCD_SCRIPTS; delete configure.OPENOCD_SCRIPTS; }
  Object.assign(common, bindings);
  common.PATH = composePath([path.dirname(values.CMAKE), path.dirname(values.NINJA), path.dirname(values.PYTHON3), path.join(values.GNURISCV_TOOLCHAIN_PATH, 'bin'), ...(values.OPENOCD ? [path.dirname(values.OPENOCD)] : [])], base);
  return {
    ...current, configureOnEdit: false, configureOnOpen: false, automaticReconfigure: false, enableAutomaticKitScan: false, autoSelectActiveFolder: false,
    useCMakePresets: 'never', cmakePath: values.CMAKE, generator: 'Ninja', environment: common,
    configureArgs: cleanArguments(current.configureArgs || [], ['CMAKE_MAKE_PROGRAM', 'python_exec', 'PYTHON_EXECUTABLE']),
    configureSettings: settings, configureEnvironment: configure, buildDirectory: slash(path.join(projectRoot || values.HPM_SDK_BASE, 'build'))
  };
}

module.exports = { mergeEnvironment, compilerName, FIELDS, PLUGIN_KEYS, VARIANTS, TOOL_NAMES, resolveExecutable, validateEnvironment, createEnvironmentPlan, composePath };
