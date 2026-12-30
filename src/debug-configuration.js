'use strict';

const { t } = require('./i18n');

const fs = require('node:fs/promises');
const path = require('node:path');
const { readText, slash } = require('./catalog');

const FIELDS = ['name', 'servertype', 'request', 'executable', 'device', 'interface', 'speed', 'runToEntryPoint', 'svdFile', 'serverpath', 'gdbPath', 'gdbTarget', 'serialNumber', 'configFiles', 'searchDir'];
const SERVERS = ['jlink', 'openocd', 'external', 'bmp'];
const SERVER_FIELDS = ['device', 'interface', 'speed', 'serverpath', 'serverArgs', 'gdbTarget', 'serialNumber', 'configFiles', 'searchDir', 'BMPGDBSerialPort', 'openOCDLaunchCommands', 'jlinkscript', 'rtos', 'preLaunchCommands', 'postLaunchCommands', 'preAttachCommands', 'postAttachCommands', 'overrideLaunchCommands', 'overrideAttachCommands', 'overrideRestartCommands', 'overrideResetCommands'];

function debugSummary(config) {
  if (!config) return { name: '', label: t("调试配置"), summary: t("打开可视化调试配置") };
  const server = { jlink: 'J-Link', openocd: 'OpenOCD', external: 'GDB', bmp: 'BMP' }[config.servertype] || config.servertype;
  return {
    name: config.name, label: `${server} · ${config.device || config.name}`,
    summary: t("{0}\n{1} · {2}\n{3}\n点击编辑调试配置", config.name, config.request === 'attach' ? t("附加") : t("启动"), server, config.executable || '')
  };
}

function valuesFromConfig(config) {
  const values = Object.fromEntries(FIELDS.map(key => [key, Array.isArray(config[key]) ? config[key].join('\n') : String(config[key] ?? '')]));
  if (config.servertype === 'bmp') values.gdbTarget = config.BMPGDBSerialPort || '';
  if (config.servertype === 'jlink') {
    const index = config.serverArgs?.lastIndexOf('-speed') ?? -1;
    values.speed = index >= 0 ? String(config.serverArgs[index + 1] || '') : '';
  }
  return values;
}

function lines(value) { return String(value || '').split(/\r?\n/).map(item => item.trim()).filter(Boolean); }

// Patch only values changed in the form. Unknown Cortex-Debug properties and
// absent optional fields must survive a round trip through the visual editor.
function updateConfig(original, values) {
  const result = structuredClone(original);
  const previous = valuesFromConfig(original);
  const switched = values.servertype !== original.servertype;
  const requestSwitched = values.request !== original.request;
  if (switched) for (const key of SERVER_FIELDS) delete result[key];
  if (requestSwitched) delete result.runToEntryPoint;
  const serverFields = {
    jlink: ['device', 'interface', 'speed', 'serverpath', 'serialNumber'],
    openocd: ['serverpath', 'configFiles', 'searchDir'], external: ['gdbTarget'], bmp: ['interface', 'BMPGDBSerialPort']
  }[values.servertype] || [];
  for (const key of FIELDS) {
    if (key === 'speed') continue;
    if (key === 'runToEntryPoint' && values.request === 'attach') continue;
    if (SERVER_FIELDS.includes(key) && !serverFields.includes(key)) continue;
    if (!switched && String(values[key] ?? '') === previous[key]) continue;
    const value = String(values[key] ?? '').trim();
    if (!value) { delete result[key]; continue; }
    result[key] = ['configFiles', 'searchDir'].includes(key) ? lines(value) : key === 'speed' ? Number(value) : value;
  }
  if (values.servertype === 'bmp' && values.gdbTarget) result.BMPGDBSerialPort = values.gdbTarget.trim();
  if (values.servertype === 'jlink' && (switched || values.speed !== previous.speed)) {
    const args = switched ? [] : [...(original.serverArgs || [])];
    for (let index = args.length - 1; index >= 0; index--) if (args[index] === '-speed') args.splice(index, 2);
    if (values.speed) args.push('-speed', values.speed.trim());
    if (args.length) result.serverArgs = args; else delete result.serverArgs;
    delete result.speed;
  }
  result.type = 'cortex-debug';
  return result;
}

function validateValues(values) {
  if (!values || typeof values !== 'object' || FIELDS.some(key => values[key] != null && typeof values[key] !== 'string')) throw new Error(t("调试配置格式无效。"));
  if (!String(values.name || '').trim()) throw new Error(t("请输入配置名称。"));
  if (!SERVERS.includes(values.servertype)) throw new Error(t("请选择支持的调试服务器。"));
  if (!['launch', 'attach'].includes(values.request)) throw new Error(t("请选择启动或附加。"));
  if (!String(values.executable || '').trim()) throw new Error(t("请选择 ELF 文件。"));
  if (values.servertype === 'jlink') {
    if (!String(values.device || '').trim()) throw new Error(t("请选择或输入 J-Link 芯片型号。"));
    if (!['jtag', 'swd'].includes(values.interface)) throw new Error(t("请选择 JTAG 或 SWD 接口。"));
    if (values.speed && (!/^\d+$/.test(values.speed) || Number(values.speed) < 1)) throw new Error(t("J-Link 速度必须为正整数（kHz）。"));
  }
  if (values.servertype === 'openocd' && !lines(values.configFiles).length) throw new Error(t("请选择 OpenOCD 配置文件。"));
  if (['external', 'bmp'].includes(values.servertype) && !String(values.gdbTarget || '').trim()) throw new Error(t("请输入 GDB 地址或 BMP 串口。"));
}

async function walkFiles(root, extension) {
  const found = [];
  async function walk(directory) {
    let entries;
    try { entries = await fs.readdir(directory, { withFileTypes: true }); }
    catch (error) { if (error.code === 'ENOENT') return; throw error; }
    for (const entry of entries) {
      if (entry.isDirectory() && !entry.name.startsWith('.')) await walk(path.join(directory, entry.name));
      else if (entry.isFile() && entry.name.endsWith(extension)) found.push(path.join(directory, entry.name));
    }
  }
  await walk(root);
  return found.sort();
}

function pathValue(filename, workspaceRoot) {
  const relative = path.relative(workspaceRoot, filename);
  return relative && !relative.startsWith('..') && !path.isAbsolute(relative) ? '${workspaceFolder}/' + slash(relative) : slash(filename);
}

async function debugCatalog(sdkRoot, workspaceRoot, boards) {
  const [probes, socs, boardFiles, svds, metadata, customBoardFiles] = await Promise.all([
    walkFiles(path.join(sdkRoot, 'boards/openocd/probes'), '.cfg'),
    walkFiles(path.join(sdkRoot, 'boards/openocd/soc'), '.cfg'),
    walkFiles(path.join(sdkRoot, 'boards/openocd/boards'), '.cfg'),
    walkFiles(path.join(sdkRoot, 'soc'), '_svd.xml'),
    Promise.all(boards.map(async board => ({ board, yaml: await readText(path.join(board.directory, `${board.name}.yaml`)) }))),
    Promise.all(boards.map(async board => {
      const filename = path.join(board.directory, `${board.name}.cfg`);
      return (await fs.stat(filename).catch(() => null))?.isFile() ? filename : null;
    }))
  ]);
  const customFiles = customBoardFiles.filter(Boolean);
  const allBoardFiles = [...new Set([...boardFiles, ...customFiles])];
  const devices = new Set();
  const defaults = {};
  const values = list => list.map(filename => pathValue(filename, workspaceRoot));
  for (const { board, yaml } of metadata) {
    const field = key => yaml.match(new RegExp(`^\\s+${key}:\\s*["']?([\\w.-]+)`, 'm'))?.[1] || '';
    const device = field('device');
    if (device) devices.add(device);
    const customFile = customFiles.find(file => path.resolve(path.dirname(file)) === path.resolve(board.directory));
    const boardFile = customFile || boardFiles.find(file => path.basename(file, '.cfg') === board.name);
    const configs = [
      probes.find(file => path.basename(file, '.cfg') === field('openocd-probe')),
      socs.find(file => path.basename(file, '.cfg') === field('openocd-soc')),
      boardFile
    ].filter(Boolean);
    defaults[board.name] = {
      soc: board.soc, device, probeName: field('openocd-probe'), probeFile: values(configs.filter(file => probes.includes(file)))[0] || '', socConfig: values(configs.filter(file => socs.includes(file)))[0] || '', boardConfig: values(configs.filter(file => boardFile && file === boardFile))[0] || '', configFiles: values(configs).join('\n'),
      svdFile: ''
    };
    const svd = svds.find(file => path.basename(file) === `${board.soc}_svd.xml`);
    if (svd) defaults[board.name].svdFile = pathValue(svd, workspaceRoot);
  }
  return { devices: [...devices].sort(), probes: values(probes), socs: values(socs), boardFiles: values(allBoardFiles), svds: values(svds), defaults };
}

module.exports = { FIELDS, SERVERS, debugSummary, valuesFromConfig, updateConfig, validateValues, debugCatalog, pathValue, lines };
