'use strict';

const { t } = require('./i18n');

const crypto = require('node:crypto');
const path = require('node:path');
const { slash } = require('./catalog');

const MANAGED_VARIABLES = ['BOARD', 'BOARD_SEARCH_PATH', 'HPM_BUILD_TYPE', 'CMAKE_BUILD_TYPE'];
const MANAGED_SETTINGS = [
  'enableAutomaticKitScan',
  'configureOnEdit', 'automaticReconfigure', 'configureOnOpen', 'autoSelectActiveFolder',
  'useCMakePresets', 'configureArgs', 'configureSettings', 'configureEnvironment',
  'defaultVariants', 'buildDirectory', 'sourceDirectory', 'cmakePath', 'generator', 'environment'
];

function definition(argument) {
  return typeof argument === 'string' ? argument.match(/^-D\s*([A-Za-z_][A-Za-z0-9_]*)(?::[^=]+)?=(.*)$/s) : null;
}

function getDefinitions(args = []) {
  const values = {};
  for (let index = 0; index < args.length; index++) {
    const argument = args[index] === '-D' ? `-D${args[++index] || ''}` : args[index];
    const match = definition(argument);
    if (match) values[match[1]] = match[2];
  }
  return values;
}

function cleanArguments(args = [], managedVariables = MANAGED_VARIABLES) {
  const result = [];
  for (let index = 0; index < args.length; index++) {
    if (args[index] === '-D') {
      const next = args[index + 1];
      if (next !== undefined) {
        const match = definition(`-D${next}`);
        if (!match || !managedVariables.includes(match[1])) result.push('-D', next);
        index++;
      } else result.push('-D');
    } else {
      const match = definition(args[index]);
      if (!match || !managedVariables.includes(match[1])) result.push(args[index]);
    }
  }
  return result;
}

function expandPath(value, sdkRoot, environment = process.env) {
  const lookup = name => {
    if (Object.hasOwn(environment, name)) return environment[name];
    if (process.platform !== 'win32') return '';
    const key = Object.keys(environment).find(item => item.toLowerCase() === name.toLowerCase());
    return key ? environment[key] : '';
  };
  return value.replace(/\$\{workspaceFolder\}/g, sdkRoot).replace(/\$\{env[:.]([^}]+)\}/g, (_match, name) => lookup(name) || '');
}

function configurationIdentity(selection, environment, args, cache, tools, buildRoot) {
  return crypto.createHash('sha256').update(JSON.stringify({
    source: slash(selection.sample.directory), board: selection.board.name, boardPath: selection.board.searchPath,
    memory: selection.memory, buildType: selection.buildType, environment, args, cache, tools, buildRoot
  })).digest('hex').slice(0, 10);
}

const SDK_ENVIRONMENT_KEYS = ['HPM_SDK_BASE', 'GNURISCV_TOOLCHAIN_PATH', 'HPM_SDK_TOOLCHAIN_VARIANT', 'CMAKE', 'NINJA', 'PYTHON3', 'OPENOCD', 'OPENOCD_SCRIPTS'];

function sdkEnvironment(current, overrides = {}) {
  const environment = { ...(current.environment || {}) };
  const configureEnvironment = { ...(current.configureEnvironment || {}) };
  // CMake Tools inherits the common environment during configure and build.
  // Migrate only SDK-owned bindings; keep unrelated configure-only overrides.
  for (const key of SDK_ENVIRONMENT_KEYS) {
    if (Object.hasOwn(configureEnvironment, key)) environment[key] = configureEnvironment[key];
    delete configureEnvironment[key];
  }
  Object.assign(environment, overrides);
  return { environment, configureEnvironment };
}

function createPlan(sdkRoot, selection, cmake, options = {}) {
  if (!selection.sample || !selection.board || !selection.memory || !['Debug', 'Release'].includes(selection.buildType)) throw new Error(t("请先选择示例、开发板、运行模式和编译配置。"));
  const args = cleanArguments(cmake.configureArgs || []);
  const cache = { ...(cmake.configureSettings || {}) };
  for (const name of MANAGED_VARIABLES) delete cache[name];
  // HPM SDK normalizes this variable before generating its File API code model.
  // Keep the cache and CMake Tools active variant identical to that model.
  Object.assign(cache, { BOARD: selection.board.name, HPM_BUILD_TYPE: selection.memory, CMAKE_BUILD_TYPE: selection.buildType.toLowerCase() });
  if (selection.board.searchPath) cache.BOARD_SEARCH_PATH = slash(selection.board.searchPath);
  const { environment, configureEnvironment } = sdkEnvironment(cmake, { HPM_SDK_BASE: slash(sdkRoot),
    ...(selection.toolchain ? { GNURISCV_TOOLCHAIN_PATH: slash(selection.toolchain) } : {}) });
  const tools = { cmakePath: cmake.cmakePath || 'cmake', generator: cmake.generator || 'Ninja', environment };
  const buildRoot = slash(path.resolve(options.projectRoot || sdkRoot));
  const identity = configurationIdentity(selection, configureEnvironment, args, cache, tools, buildRoot);
  const buildDirectory = slash(path.join(buildRoot, 'build'));
  return {
    configureOnEdit: false, automaticReconfigure: false, configureOnOpen: false, enableAutomaticKitScan: false, autoSelectActiveFolder: false,
    useCMakePresets: 'never', configureArgs: args, configureSettings: cache, configureEnvironment,
    defaultVariants: { buildType: { default: selection.buildType.toLowerCase(), choices: {
      debug: { short: 'Debug', buildType: 'debug' }, release: { short: 'Release', buildType: 'release' }
    } } },
    ...tools, buildRoot, buildDirectory, sourceDirectory: slash(selection.sample.directory), buildSignature: identity
  };
}

function snapshotSettings(configuration, scope = 'workspaceFolderValue') {
  const snapshot = {};
  for (const key of MANAGED_SETTINGS) {
    const value = configuration.inspect(key)?.[key === 'autoSelectActiveFolder' ? 'workspaceValue' : scope];
    snapshot[key] = value === undefined ? { exists: false } : { exists: true, value };
  }
  return snapshot;
}

function stableValue(value) {
  if (Array.isArray(value)) return value.map(stableValue);
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map(key => [key, stableValue(value[key])]));
  return value;
}

function containsSettings(actual, expected) {
  if (!expected || typeof expected !== 'object' || Array.isArray(expected)) return JSON.stringify(stableValue(actual)) === JSON.stringify(stableValue(expected));
  return !!actual && Object.keys(expected).every(key => containsSettings(actual[key], expected[key]));
}

function matchesPlan(plan, current) {
  // VS Code merges object defaults into defaultVariants (including long descriptions
  // and additional default choices). Those extra defaults do not mean a failed apply.
  return !!plan && MANAGED_SETTINGS.every(key => key === 'defaultVariants'
    ? containsSettings(current[key], plan[key])
    : JSON.stringify(stableValue(current[key])) === JSON.stringify(stableValue(plan[key])));
}

async function restoreSnapshot(configuration, snapshot, target) {
  // Disable triggers first; restore their original values only after source and parameters are coherent.
  for (const key of ['configureOnEdit', 'automaticReconfigure', 'configureOnOpen']) await configuration.update(key, false, target);
  const triggers = new Set(['configureOnEdit', 'automaticReconfigure', 'configureOnOpen']);
  for (const key of [...MANAGED_SETTINGS.filter(key => !triggers.has(key)), ...triggers]) {
    const entry = snapshot[key];
    if (!entry || typeof entry.exists !== 'boolean') throw new Error(t("设置备份缺少字段：{0}", key));
    await configuration.update(key, entry.exists ? entry.value : undefined, key === 'autoSelectActiveFolder' ? 2 : target);
  }
}

async function applyPlan(configuration, plan, target, scope = 'workspaceFolderValue', { force = false } = {}) {
  const before = snapshotSettings(configuration, scope);
  try {
    // autoSelectActiveFolder is a VS Code "window" setting. ConfigurationTarget.Workspace
    // is 2; attempting to write it at folder scope fails in a multi-root workspace.
    for (const key of MANAGED_SETTINGS) {
      const entry = before[key];
      // Avoid a file write and a configuration-change event for every unchanged key.
      if (!force && entry.exists && JSON.stringify(stableValue(entry.value)) === JSON.stringify(stableValue(plan[key]))) continue;
      await configuration.update(key, plan[key], key === 'autoSelectActiveFolder' ? 2 : target);
    }
  } catch (error) {
    try { await restoreSnapshot(configuration, before, target); }
    catch (rollbackError) { throw new Error(t("{0}；回滚未完成：{1}。请使用备份恢复设置。", error.message, rollbackError.message)); }
    throw error;
  }
}

module.exports = { SDK_ENVIRONMENT_KEYS, sdkEnvironment, MANAGED_SETTINGS, MANAGED_VARIABLES, getDefinitions, cleanArguments, expandPath, createPlan, snapshotSettings, matchesPlan, restoreSnapshot, applyPlan };
