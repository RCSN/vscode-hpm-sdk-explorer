'use strict';

const { t } = require('./i18n');

const path = require('node:path');
const { expandPath } = require('./configuration');
const { valuesFromConfig, updateConfig, pathValue, lines } = require('./debug-configuration');

const PROBES = [
  { id: 'jlink', label: 'J-Link', servertype: 'jlink' },
  { id: 'dap', label: 'CMSIS-DAP', nameKey: 'cmsis_dap', servertype: 'openocd', file: 'cmsis_dap.cfg' },
  { id: 'ft2232', label: 'FT2232', servertype: 'openocd', file: 'ft2232.cfg' },
  { id: 'nds_aice_micro', label: 'nds_aice_micro', servertype: 'openocd', file: 'nds_aice_micro.cfg' }
];
function debugName(probe) {
  const label = probe.custom ? probe.label : probe.nameKey || probe.id.replace(/^sdk:/, '');
  const stem = String(label || 'custom').trim().toLowerCase().replace(/[^\p{L}\p{N}_-]+/gu, '_').replace(/^_+|_+$/g, '') || 'custom';
  const prefixed = stem.startsWith('hpm_') ? stem : `hpm_${stem}`;
  return prefixed.endsWith('_debug') ? prefixed : `${prefixed}_debug`;
}
const MANAGED_GROUP = 'HPM SDK Explorer';
const ALIAS_GROUP = 'HPM SDK Explorer aliases';
function owned(config) { return managed(config) || config?.type === 'cortex-debug' && config.presentation?.group === ALIAS_GROUP; }
function boardProbeId(board) {
  const name = String(board?.openocdProbe || '').replace(/\.cfg$/i, '');
  return PROBES.find(probe => probe.file === `${name}.cfg` || probe.id === name)?.id || (name && /^[\w.-]+$/.test(name) ? `sdk:${name}` : 'jlink');
}

function probeId(config) {
  if (config?.servertype === 'jlink') return 'jlink';
  if (config?.servertype === 'openocd') {
    const probe = PROBES.find(item => item.file && config.configFiles?.some(file => file.replace(/\\/g, '/').split('/').pop() === item.file));
    if (probe) return probe.id;
  }
  return config?.name ? `custom:${config.name}` : 'jlink';
}
function managed(config) { return config?.type === 'cortex-debug' && config.presentation?.group === MANAGED_GROUP; }

function automaticConfig(original, { probe, defaults, choices, workspaceRoot, sdkRoot, executable, gdbPath, openocdPath, followBoard = true }) {
  const values = valuesFromConfig(original);
  const server = probe.servertype;
  const switched = server !== original.servertype;
  Object.assign(values, { servertype: server, name: original.name || debugName(probe), request: original.request || 'launch' });
  if (!values.interface || switched) values.interface = 'jtag';
  if (!values.runToEntryPoint && values.request === 'launch') values.runToEntryPoint = 'main';
  if (switched) values.serverpath = '';
  if (followBoard) {
    values.executable = executable;
    values.svdFile = defaults.svdFile || '';
    if (server === 'jlink') {
      if (!defaults.device) throw new Error(t("当前板卡未声明 J-Link device，请在配置中填写自定义参数。"));
      values.device = defaults.device;
    }
    if (server === 'openocd') {
      const probeFile = probe.file && (probe.custom ? probe.file : choices.probes.find(file => path.posix.basename(file.replace(/\\/g, '/')) === probe.file));
      if (!probeFile) throw new Error(t("找不到所选调试接口的探针脚本，请在配置中选择自定义探针文件。"));
      if (!defaults.socConfig || !defaults.boardConfig) throw new Error(t("当前板卡缺少 OpenOCD SoC 或板卡脚本，请在配置中补充或关闭跟随板卡。"));
      const normalized = file => path.resolve(workspaceRoot, expandPath(file, workspaceRoot)).replace(/\\/g, '/').toLowerCase();
      const known = new Set([...choices.probes, ...choices.socs, ...choices.boardFiles].map(normalized));
      const extras = switched ? [] : lines(values.configFiles).filter(file => !known.has(normalized(file)) && !/\/boards\/openocd\/(?:probes|soc|boards)\//i.test(normalized(file)) && normalized(file) !== normalized(probe.file || probeFile));
      values.configFiles = [...new Set([probeFile, defaults.socConfig, defaults.boardConfig, ...extras])].join('\n');
    }
  }
  values.executable ||= executable;
  if (gdbPath && (followBoard || !values.gdbPath)) values.gdbPath = gdbPath;
  if (server === 'openocd' && !values.serverpath) values.serverpath = openocdPath || '';
  const result = updateConfig(original, values);
  result.type = 'cortex-debug';
  result.cwd = pathValue(sdkRoot, workspaceRoot);
  if (server === 'openocd') result.searchDir = [...new Set([pathValue(path.join(sdkRoot, 'boards/openocd'), workspaceRoot), ...(result.searchDir || []).filter(directory => !followBoard || !/[/\\]boards[/\\]openocd[/\\]?$/i.test(directory))])];
  return result;
}

module.exports = { PROBES, debugName, MANAGED_GROUP, ALIAS_GROUP, managed, owned, boardProbeId, probeId, automaticConfig };
