'use strict';

const { t } = require('./i18n');

const fs = require('node:fs/promises');
const path = require('node:path');
const { readText } = require('./catalog');

const STATE_FILE = '.hpm-explorer-build.json';

function normalized(value) {
  const resolved = path.resolve(value);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function buildRootOf(rootOrPlan, maybePlan) {
  const plan = maybePlan || rootOrPlan;
  const fallback = typeof rootOrPlan === 'string' ? rootOrPlan : '';
  return path.resolve(plan?.buildRoot || plan?.projectRoot || fallback);
}

async function validateBuildDirectory(rootOrPlan, maybePlan) {
  const plan = maybePlan || rootOrPlan;
  const buildRoot = buildRootOf(rootOrPlan, maybePlan);
  const expected = path.join(buildRoot, 'build');
  if (normalized(plan.buildDirectory) !== normalized(expected)) throw new Error(t("构建目录必须是当前 SDK 根目录下的 build 或当前工程根目录下的 build，已停止清理。"));
  const sourceInsideBuild = path.relative(expected, path.resolve(plan.sourceDirectory));
  if (!sourceInsideBuild || (!sourceInsideBuild.startsWith(`..${path.sep}`) && sourceInsideBuild !== '..' && !path.isAbsolute(sourceInsideBuild))) throw new Error(t("示例源码/工程源码位于 build 内，不能清理这个目录。"));
  const stat = await fs.lstat(expected).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
  if (stat) {
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error(t("build 必须是普通目录，不能是文件、符号链接或目录联接。"));
    const [realRoot, realBuild] = await Promise.all([fs.realpath(buildRoot), fs.realpath(expected)]);
    if (normalized(realBuild) !== normalized(path.join(realRoot, 'build'))) throw new Error(t("构建目录的实际位置不在当前工程或 SDK 内，已停止清理。"));
  }
  return { directory: expected, exists: !!stat };
}

function parseCache(text) {
  const cache = {};
  for (const line of text.split(/\r?\n/)) {
    const match = line.match(/^([^#/:][^:=]*):[^=]*=(.*)$/);
    if (match) cache[match[1]] = match[2];
  }
  return cache;
}

async function assessBuild(sdkRoot, plan) {
  const { directory, exists } = await validateBuildDirectory(sdkRoot, plan);
  if (!exists || !(await fs.readdir(directory)).length) return { needsClean: false, reason: t("首次构建") };
  let state;
  try { state = JSON.parse(await readText(path.join(directory, STATE_FILE))); }
  catch (error) { if (!(error instanceof SyntaxError)) throw error; }
  if (state?.version !== 1 || state.signature !== plan.buildSignature) return { needsClean: true, reason: t("构建配置已切换，或发现旧构建产物") };
  const cache = parseCache(await readText(path.join(directory, 'CMakeCache.txt')));
  if (!cache.CMAKE_HOME_DIRECTORY || normalized(cache.CMAKE_HOME_DIRECTORY) !== normalized(plan.sourceDirectory)) return { needsClean: true, reason: t("缓存中的示例源目录已改变") };
  for (const key of ['BOARD', 'HPM_BUILD_TYPE', 'CMAKE_BUILD_TYPE']) {
    if (String(cache[key] || '').toLowerCase() !== String(plan.configureSettings[key]).toLowerCase()) return { needsClean: true, reason: t("缓存中的 {0} 已改变", key) };
  }
  return { needsClean: false, reason: t("沿用当前构建缓存") };
}

async function writeBuildState(sdkRoot, plan) {
  const { directory } = await validateBuildDirectory(sdkRoot, plan);
  await fs.writeFile(path.join(directory, STATE_FILE), JSON.stringify({ version: 1, signature: plan.buildSignature }, null, 2));
}

async function verifyConfiguredBuild(sdkRoot, plan) {
  const { directory } = await validateBuildDirectory(sdkRoot, plan);
  const cache = parseCache(await readText(path.join(directory, 'CMakeCache.txt')));
  if (!cache.CMAKE_HOME_DIRECTORY || normalized(cache.CMAKE_HOME_DIRECTORY) !== normalized(plan.sourceDirectory)) throw new Error(t("CMake 实际源目录尚未切换成功：期望 {0}，实际 {1}。已停止编译，请重新配置。", plan.sourceDirectory, cache.CMAKE_HOME_DIRECTORY || t("未生成缓存")));
  for (const key of ['BOARD', 'HPM_BUILD_TYPE', 'CMAKE_BUILD_TYPE']) {
    if (String(cache[key] || '').toLowerCase() !== String(plan.configureSettings[key]).toLowerCase()) throw new Error(t("CMake 实际的 {0} 与所选配置不一致，已停止编译，请重新配置。", key));
  }
}

module.exports = { STATE_FILE, validateBuildDirectory, parseCache, assessBuild, writeBuildState, verifyConfiguredBuild };
