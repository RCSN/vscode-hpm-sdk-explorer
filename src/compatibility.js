'use strict';

const { t } = require('./i18n');

const { execFile } = require('node:child_process');
const path = require('node:path');

function unchecked(sample, reason) {
  return { status: sample.metadata ? 'unknown' : 'unrestricted', reason: sample.metadata ? reason : t("无板卡依赖声明"), excludedTargets: [] };
}

function executeChecker(executable, request, environment) {
  return new Promise((resolve, reject) => {
    const child = execFile(executable, [path.join(__dirname, 'check_compatibility.py')], {
      windowsHide: true, timeout: 30000, maxBuffer: 8 * 1024 * 1024,
      env: { ...environment, PYTHONDONTWRITEBYTECODE: '1', PYTHONIOENCODING: 'utf-8' }
    }, (error, stdout, stderr) => {
      let response;
      try { response = JSON.parse(stdout); } catch { /* Report the subprocess failure below. */ }
      if (error || response?.error || !response?.results) reject(new Error(response?.error || stderr.trim().slice(-500) || error?.message || t("SDK 检查没有返回有效结果")));
      else resolve(Object.fromEntries(Object.entries(response.results).map(([id, result]) => [id, { ...result, reason: result.reasonKey ? t(result.reasonKey, ...(result.reasonArgs || [])) : result.reason }])));
    });
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify(request));
  });
}

async function checkCompatibility(sdkRoot, board, samples, { pythonPath = '', environment = process.env } = {}) {
  const defaults = Object.fromEntries(samples.map(sample => [sample.id, unchecked(sample, t("板卡依赖待验证"))]));
  if (!samples.some(sample => sample.metadata)) return { results: defaults, warning: '' };
  const candidates = pythonPath ? [pythonPath] : process.platform === 'win32' ? ['python', 'python3'] : ['python3', 'python'];
  let lastError;
  for (const executable of candidates) {
    try {
      const results = await executeChecker(executable, {
        sdkRoot, boardYaml: path.join(board.directory, `${board.name}.yaml`),
        samples: samples.map(sample => ({ id: sample.id, metadata: sample.metadata }))
      }, environment);
      return { results: { ...defaults, ...results }, warning: '' };
    } catch (error) { lastError = error; }
  }
  const warning = t("板卡筛选未完成：{0}。可在 hpmExplorer.pythonPath 设置 SDK 使用的 Python（需要 PyYAML）。", lastError?.message || t("找不到 Python"));
  return { results: Object.fromEntries(samples.map(sample => [sample.id, unchecked(sample, warning)])), warning };
}

function isExcludedTarget(result, memory, buildType) {
  return (result?.excludedTargets || []).includes(`${memory}_${buildType}`.toLowerCase());
}

module.exports = { checkCompatibility, isExcludedTarget };
