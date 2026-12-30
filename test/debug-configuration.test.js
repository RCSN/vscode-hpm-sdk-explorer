'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const fsSync = require('node:fs');
const { parseJsonc } = require('../src/launch-file');
const path = require('node:path');
const os = require('node:os');
const { debugCatalog, valuesFromConfig, updateConfig, validateValues } = require('../src/debug-configuration');
const { DebugView } = require('../src/debug-view');
const { managed, automaticConfig, PROBES, debugName, owned, boardProbeId } = require('../src/debug-probes');

const jlink = { name: 'JLink', type: 'cortex-debug', request: 'launch', servertype: 'jlink', device: 'HPM6880xBDx', interface: 'jtag', executable: '${workspaceFolder}/build/output/demo.elf', runToEntryPoint: 'main', preLaunchTask: 'Build', preLaunchCommands: ['monitor custom'], customProperty: { preserve: true } };

test('round trip preserves unknown settings, tasks, commands, arrays and absent defaults', () => {
  for (const config of [jlink, { ...jlink, servertype: 'openocd', configFiles: ['interface.cfg', 'chip.cfg', 'extra.cfg'], searchDir: [] }]) {
    assert.deepEqual(updateConfig(config, valuesFromConfig(config)), config);
  }
  const values = { ...valuesFromConfig(jlink), device: 'HPM5151xPEx', speed: '4000' };
  const changed = updateConfig(jlink, values);
  assert.equal(changed.device, 'HPM5151xPEx');
  assert.deepEqual(changed.serverArgs, ['-speed', '4000']);
  assert.equal(changed.speed, undefined);
  assert.equal(changed.preLaunchTask, 'Build');
  assert.deepEqual(changed.customProperty, { preserve: true });
  assert.deepEqual(jlink.preLaunchCommands, ['monitor custom']);
});

test('J-Link speed uses serverArgs and preserves unrelated server arguments', () => {
  const config = { ...jlink, serverArgs: ['-log', 'probe.log', '-speed', '2000'] };
  const values = valuesFromConfig(config);
  assert.equal(values.speed, '2000');
  assert.deepEqual(updateConfig(config, values), config);
  assert.deepEqual(updateConfig(config, { ...values, speed: '4000' }).serverArgs, ['-log', 'probe.log', '-speed', '4000']);
  assert.deepEqual(updateConfig(config, { ...values, speed: '' }).serverArgs, ['-log', 'probe.log']);
});

test('switching servers clears incompatible commands and connection properties', () => {
  const original = { ...jlink, serialNumber: '123', overrideLaunchCommands: ['monitor jlink-only'] };
  const values = { ...valuesFromConfig(original), servertype: 'openocd', configFiles: 'probe.cfg\nsoc.cfg\nboard.cfg' };
  const changed = updateConfig(original, values);
  assert.deepEqual(changed.configFiles, ['probe.cfg', 'soc.cfg', 'board.cfg']);
  for (const key of ['device', 'interface', 'serialNumber', 'preLaunchCommands', 'overrideLaunchCommands']) assert.equal(changed[key], undefined);
  assert.equal(changed.preLaunchTask, 'Build');
});

test('BMP serial port maps to the correct Cortex-Debug property', () => {
  const config = { ...jlink, servertype: 'bmp', BMPGDBSerialPort: '//./COM80' };
  assert.equal(valuesFromConfig(config).gdbTarget, '//./COM80');
  const changed = updateConfig(config, { ...valuesFromConfig(config), gdbTarget: '//./COM81' });
  assert.equal(changed.BMPGDBSerialPort, '//./COM81');
  assert.equal(changed.gdbTarget, undefined);
});

test('invalid fields are rejected before saving; attach does not acquire a run-to command', () => {
  const values = valuesFromConfig(jlink);
  validateValues(values);
  for (const patch of [{ name: '' }, { speed: '0' }, { speed: '4e3' }, { speed: '-4' }, { device: '' }, { request: 'bad' }, { executable: '' }, { servertype: 'openocd', configFiles: '' }, { servertype: 'external', gdbTarget: '' }, { device: {} }]) {
    assert.throws(() => validateValues({ ...values, ...patch }));
  }
  const changed = updateConfig(jlink, { ...values, request: 'attach' });
  assert.equal(changed.runToEntryPoint, undefined);
});

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'hpm-debug-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  async function write(name, content) { await fs.mkdir(path.dirname(path.join(root, name)), { recursive: true }); await fs.writeFile(path.join(root, name), content); }
  await write('boards/hpm5100evk/hpm5100evk.yaml', 'board:\n  soc: HPM5151\n  device: HPM5151xPEx # JLink\n  openocd-soc: hpm5100\n  openocd-probe: cmsis_dap\n');
  for (const name of ['boards/openocd/probes/ft2232.cfg', 'boards/openocd/probes/nds_aice_micro.cfg', 'boards/openocd/probes/cmsis_dap.cfg', 'boards/openocd/soc/hpm5100.cfg', 'boards/openocd/boards/hpm5100evk.cfg', 'soc/HPM5100/HPM5151/HPM5151_svd.xml']) await write(name, 'fixture');
  return { root, write, board: { name: 'hpm5100evk', soc: 'HPM5151', openocdProbe: 'cmsis_dap', directory: path.join(root, 'boards/hpm5100evk') } };
}

test('board defaults come from SDK metadata and only existing files are offered', async t => {
  const { root, board } = await fixture(t);
  const choices = await debugCatalog(root, root, [board]);
  assert.deepEqual(choices.devices, ['HPM5151xPEx']);
  assert.equal(choices.defaults.hpm5100evk.device, 'HPM5151xPEx');
  assert.equal(choices.defaults.hpm5100evk.configFiles, '${workspaceFolder}/boards/openocd/probes/cmsis_dap.cfg\n${workspaceFolder}/boards/openocd/soc/hpm5100.cfg\n${workspaceFolder}/boards/openocd/boards/hpm5100evk.cfg');
  assert.equal(choices.defaults.hpm5100evk.svdFile, '${workspaceFolder}/soc/HPM5100/HPM5151/HPM5151_svd.xml');
  const missing = await debugCatalog(root, root, [{ ...board, soc: 'missing' }]);
  assert.equal(missing.defaults.hpm5100evk.svdFile, '');
});

async function mockView(t) {
  const fixtureData = await fixture(t);
  const { root, write, board } = fixtureData;
  const originalText = '// original commented alternatives\n' + JSON.stringify({ version: '0.2.0', configurations: [jlink, { name: 'Other', type: 'cppdbg' }], inputs: [{ id: 'keep' }] }, null, 2);
  await write('.vscode/launch.json', originalText);
  let configs = structuredClone([jlink, { name: 'Other', type: 'cppdbg' }]);
  let compounds = [];
  const state = new Map();
  state.set(`${root}:debug:interfaces`,{probeId:'jlink',probeSelection:'user'});
  const folder = { name: 'test-sdk', uri: { fsPath: root, toString: () => root } };
  const explorer = { folder, storageKey: root, sdkRoot: root, boards: [board], selectedBoard: board, selection: { board: board.name }, target: 2, output: { appendLine() {} }, publish() {}, cmake: { get: (_key, fallback) => fallback } };
  const debugSettings = {};
  let startCall;
  const vscode = {
    workspace: { textDocuments: [], getConfiguration: section => section === 'launch' ? ({ get: (key,fallback) => { try { const data=parseJsonc(fsSync.readFileSync(path.join(root,'.vscode/launch.json'),'utf8')).value; configs=data.configurations||[];compounds=data.compounds||[]; } catch { /* VS Code retains the last valid configuration. */ } return key === 'configurations' ? configs : key === 'compounds' ? compounds : fallback; }, update: async (key, value) => { if(key === 'compounds') compounds = value; else configs = value; await write('.vscode/launch.json', JSON.stringify({ version: '0.2.0', configurations: configs, compounds, inputs: [{ id: 'keep' }] }, null, 2)); } }) : section === 'debug' ? { get: key => debugSettings[key], inspect: () => ({}), update: async (key,value) => {debugSettings[key]=value;} } : { get: (_key,fallback) => fallback } },
    extensions: { getExtension: () => ({}) },
    debug: { startDebugging: async (...args) => { startCall = args; return true; } }
  };
  const view = new DebugView(explorer, { workspaceState: { get: key => state.get(key), update: async (key, value) => state.set(key, value) } }, vscode);
  return { ...fixtureData, originalText, view, vscode, folder, explorer, debugSettings, state, configs: () => vscode.workspace.getConfiguration('launch').get('configurations'), startCall: () => startCall };
}

test('custom save backs up JSONC and preserves other profiles without starting debugging', async t => {
  const { view, root, originalText, configs, startCall, folder } = await mockView(t);
  const model = await view.model();
  const saved = await view.save({ ...model, createCustom: true, values: { ...model.values, name: 'Visual JLink', device: 'HPM5151xPEx' } });
  assert.equal(saved.values.name, 'Visual JLink');
  const backups = (await fs.readdir(path.join(root, '.vscode'))).filter(name => name.startsWith('hpm-explorer.launch-backup.'));
  assert.equal(backups.length, 1);
  assert.equal(await fs.readFile(path.join(root, '.vscode', backups[0]), 'utf8'), originalText);
  assert.deepEqual(configs().find(config => config.name === 'Other'), { name: 'Other', type: 'cppdbg' });
  assert.deepEqual(configs().find(config => config.name === 'JLink'), jlink);
  assert.deepEqual(configs().find(managed).preLaunchTask, 'Build');
  assert.equal(startCall(), undefined);
});

test('stale drafts and unsaved launch files cannot overwrite user changes', async t => {
  const { view, write, vscode, root } = await mockView(t);
  const model = await view.model();
  await write('.vscode/launch.json', '// changed externally');
  await assert.rejects(view.save(model), /已改变/);
  assert.equal(await fs.readFile(path.join(root, '.vscode/launch.json'), 'utf8'), '// changed externally');
  vscode.workspace.textDocuments.push({ uri: { fsPath: path.join(root, '.vscode/launch.json') }, isDirty: true });
  await assert.rejects(view.model(), /未保存/);
});

test('duplicate names are rejected and a no-change save does not rewrite JSONC', async t => {
  const { view, root, originalText } = await mockView(t);
  await view.sync();
  const afterSync = await fs.readFile(path.join(root, '.vscode/launch.json'), 'utf8');
  let model = await view.model();
  await view.save(model);
  assert.equal(await fs.readFile(path.join(root, '.vscode/launch.json'), 'utf8'), afterSync);
  model = await view.model();
  await assert.rejects(view.save({ ...model, createCustom: true, values: { ...model.values, name: 'Other' } }), /名称已存在/);
});


test('interface selection rewrites one managed launch configuration, hides the native duplicate, and never starts debug', async t => {
  const { view, configs, startCall, debugSettings } = await mockView(t);
  await view.sync();
  assert.equal(debugSettings.showInStatusBar,'never');
  for (const id of ['dap','ft2232','nds_aice_micro','jlink']) {
    await view.selectProbe(id);
    const active=configs().find(managed);
    assert.equal(active.name,`hpm_${id === 'dap' ? 'cmsis_dap' : id}_debug`);
    assert.equal(configs().filter(managed).length,1);
    assert.equal(view.summary().probeId,id);
    if(id==='jlink') {
      assert.equal(active.device,'HPM5151xPEx');
      assert.equal(active.configFiles,undefined);
    } else {
      assert.equal(active.servertype,'openocd');
      assert.ok(active.configFiles[0].endsWith((id==='dap'?'cmsis_dap':id)+'.cfg'));
      assert.ok(active.configFiles[1].endsWith('/soc/hpm5100.cfg'));
      assert.ok(active.configFiles[2].endsWith('/boards/hpm5100evk.cfg'));
    }
    assert.equal(startCall(),undefined);
  }
});

test('board changes replace the old target and SVD while preserving the chosen probe and unrelated profiles', async t => {
  const { view, configs, explorer, write, root, startCall } = await mockView(t);
  await write('boards/hpm5300evk/hpm5300evk.yaml','board:\n  soc: HPM5361\n  device: HPM5361xCBx\n  openocd-soc: hpm5300\n  openocd-probe: ft2232\n');
  for(const name of ['boards/openocd/soc/hpm5300.cfg','boards/openocd/boards/hpm5300evk.cfg','soc/HPM5300/HPM5361/HPM5361_svd.xml']) await write(name,'fixture');
  const board={name:'hpm5300evk',soc:'HPM5361',directory:path.join(root,'boards/hpm5300evk')};
  explorer.boards.push(board); view.invalidate();
  await view.selectProbe('dap');
  explorer.selection.board=board.name; explorer.selectedBoard=board;
  await view.sync();
  let active=configs().find(managed);
  assert.deepEqual(active.configFiles,['${workspaceFolder}/boards/openocd/probes/cmsis_dap.cfg','${workspaceFolder}/boards/openocd/soc/hpm5300.cfg','${workspaceFolder}/boards/openocd/boards/hpm5300evk.cfg']);
  assert.equal(active.svdFile,'${workspaceFolder}/soc/HPM5300/HPM5361/HPM5361_svd.xml');
  assert.equal(view.summary().probeId,'dap');
  await view.selectProbe('jlink');
  active=configs().find(managed);
  assert.equal(active.device,'HPM5361xCBx');
  assert.deepEqual(configs().find(config=>config.name==='JLink'),jlink);
  assert.equal(startCall(),undefined);
});

test('a custom probe follows board scripts and manual mode preserves explicit target parameters', async t => {
  const { view, configs, write, startCall } = await mockView(t);
  await write('.vscode/my-probe.cfg','adapter driver custom');
  await view.sync();
  const model=await view.model();
  await view.save({...model,createCustom:true,probeFile:'${workspaceFolder}/.vscode/my-probe.cfg',values:{...model.values,name:'My probe',servertype:'openocd'}});
  const active=configs().find(managed);
  assert.equal(active.configFiles[0],'${workspaceFolder}/.vscode/my-probe.cfg');
  assert.equal(active.configFiles[1],'${workspaceFolder}/boards/openocd/soc/hpm5100.cfg');
  assert.equal(view.summary().probeId,'custom:My probe');
  const custom=await view.model();
  await view.save({...custom,followBoard:false,values:{...custom.values,configFiles:'manual-probe.cfg\nmanual-soc.cfg',svdFile:'manual.xml'}});
  await view.sync();
  assert.deepEqual(configs().find(managed).configFiles,['manual-probe.cfg','manual-soc.cfg']);
  assert.equal(configs().find(managed).svdFile,'manual.xml');
  assert.equal(startCall(),undefined);
});

test('native debug resolution refreshes only the owned launch configuration and does not start a session', async t => {
  const { view, configs, folder, startCall } = await mockView(t);
  await view.sync();
  const active=configs().find(managed);
  const resolved=await view.resolve(folder,active);
  assert.equal(resolved.device,'HPM5151xPEx');
  assert.deepEqual(await view.resolve(folder,jlink),jlink);
  assert.equal(startCall(),undefined);
});


test('switching SDK paths removes obsolete SDK target scripts but preserves unrelated helper scripts', async t => {
  const { root, board } = await fixture(t);
  const choices=await debugCatalog(root,root,[board]);
  const config=automaticConfig({name:'OpenOCD',type:'cortex-debug',servertype:'openocd',request:'launch',executable:'old.elf',configFiles:['D:/previous-sdk/boards/openocd/probes/cmsis_dap.cfg','D:/previous-sdk/boards/openocd/soc/old-chip.cfg','D:/previous-sdk/boards/openocd/boards/old-board.cfg','extra/helper.cfg'],searchDir:['D:/previous-sdk/boards/openocd','extra/scripts']},{probe:PROBES[1],defaults:choices.defaults[board.name],choices,workspaceRoot:root,sdkRoot:root,executable:'new.elf'});
  assert.equal(config.configFiles.length,4);
  assert.equal(config.configFiles[3],'extra/helper.cfg');
  assert.ok(config.configFiles.every(file=>!file.includes('previous-sdk')));
  assert.deepEqual(config.searchDir,['${workspaceFolder}/boards/openocd','extra/scripts']);
});


test('debug names identify built-in interfaces and custom names without overwriting user profiles', async t => {
  for (const probe of PROBES) assert.equal(debugName(probe), `hpm_${probe.nameKey || probe.id}_debug`);
  assert.equal(debugName({custom:true,label:'My custom probe'}),'hpm_my_custom_probe_debug');
  const { view, configs, vscode }=await mockView(t);
  await vscode.workspace.getConfiguration('launch').update('configurations',[...configs(),{name:'hpm_jlink_debug',type:'cppdbg',request:'launch'}]);
  await view.sync();
  assert.equal(configs().find(managed).name,'hpm_jlink_debug_2');
  assert.deepEqual(configs().find(config=>config.name==='hpm_jlink_debug'),{name:'hpm_jlink_debug',type:'cppdbg',request:'launch'});
  await view.selectProbe('dap');
  assert.equal(configs().find(managed).name,'hpm_cmsis_dap_debug');
});


test('legacy HPM SDK launch names and compound references migrate with the selected interface', async t => {
  const { view, configs, vscode }=await mockView(t);
  await view.sync();
  const launch=vscode.workspace.getConfiguration('launch');
  const legacy=configs();legacy.find(managed).name='HPM SDK';
  await launch.update('configurations',legacy);
  await launch.update('compounds',[{name:'Group',configurations:['HPM SDK','JLink',{name:'HPM SDK',folder:'test-sdk'},{name:'HPM SDK',folder:'another-folder'}]}]);
  await view.sync();
  assert.equal(configs().find(managed).name,'hpm_jlink_debug');
  assert.deepEqual(launch.get('compounds')[0].configurations,['HPM SDK','JLink',{name:'HPM SDK',folder:'test-sdk'},{name:'HPM SDK',folder:'another-folder'}]);
  assert.ok(configs().some(config=>owned(config)&&!managed(config)&&config.name==='HPM SDK'&&config.presentation.hidden));
  await view.selectProbe('dap');
  assert.equal(launch.get('compounds')[0].configurations[0],'HPM SDK');
  assert.equal(configs().find(config=>owned(config)&&!managed(config)).servertype,'openocd');
});

test('new custom interfaces with a debug suffix still get unique launch names', async t => {
  const { view, configs }=await mockView(t);
  await view.sync();
  const model=await view.model();
  await view.save({...model,createCustom:true,values:{...model.values,name:'custom_debug'}});
  assert.equal(configs().find(managed).name,'hpm_custom_debug');
  assert.equal(new Set(configs().map(config=>config.name)).size,configs().length);
});


test('board YAML chooses defaults until an explicit interface choice, including across reloads', async t => {
  const { view, explorer, state, configs, board, root, write }=await mockView(t);
  state.delete(`${root}:debug:interfaces`);
  assert.equal(view.settings().probeSelection,'board');
  assert.equal(view.settings().probeId,'dap');
  await view.sync();
  assert.equal(configs().find(managed).name,'hpm_cmsis_dap_debug');
  const ftBoard={...board,name:'hpm6e00evk',openocdProbe:'ft2232'};
  await write('boards/hpm6e00evk/hpm6e00evk.yaml','board:\n  soc: HPM5151\n  device: HPM5151xPEx\n  openocd-soc: hpm5100\n  openocd-probe: ft2232\n');
  await write('boards/openocd/boards/hpm6e00evk.cfg','fixture');
  explorer.boards.push(ftBoard);ftBoard.directory=path.join(root,'boards/hpm6e00evk');
  explorer.selection.board=ftBoard.name;explorer.selectedBoard=ftBoard;view.invalidate();
  await view.sync();
  assert.equal(configs().find(managed).name,'hpm_ft2232_debug');
  await view.selectProbe('jlink');
  explorer.selection.board=board.name;explorer.selectedBoard=board;
  await view.sync();
  assert.equal(view.settings().probeSelection,'user');
  assert.equal(view.settings().probeId,'jlink');
  assert.equal(configs().find(managed).name,'hpm_jlink_debug');
  const restarted=new DebugView(explorer,view.context,view.vscode);
  assert.equal(restarted.settings().probeId,'jlink');
  await restarted.selectProbe('board-default');
  assert.equal(restarted.settings().probeId,'dap');
});

test('editing an imported user profile saves only a plugin template and never modifies its source', async t => {
  const { view, configs, root, originalText }=await mockView(t);
  await view.selectProbe('custom:JLink');
  const model=await view.model();
  await view.save({...model,followBoard:false,values:{...model.values,device:'HPM5301xEGx',speed:'8000'}});
  assert.deepEqual(configs().find(config=>config.name==='JLink'),jlink);
  assert.equal(configs().find(managed).device,'HPM5301xEGx');
  const text=await fs.readFile(path.join(root,'.vscode/launch.json'),'utf8');
  const originalNode=parseJsonc(originalText).children.find(property=>property.key==='configurations').node.children[0];
  assert.ok(text.includes(originalText.slice(originalNode.start,originalNode.end)));
  assert.ok(text.includes('// original commented alternatives'));
});


test('legacy FT2232 state without a user-selection marker follows HPM5100EVK CMSIS-DAP defaults', async t => {
  const {view,state,root,configs,explorer,board}=await mockView(t);
  state.set(`${root}:debug:interfaces`,{probeId:'ft2232',templates:{},followByProbe:{},customFiles:{}});
  assert.equal(view.settings().probeSelection,'board');
  assert.equal(view.settings().probeId,'dap');
  await view.sync();
  assert.equal(view.summary().label,'CMSIS-DAP');
  assert.equal(configs().find(managed).name,'hpm_cmsis_dap_debug');
  assert.ok(configs().find(managed).configFiles[0].endsWith('/cmsis_dap.cfg'));
  await view.selectProbe('ft2232');
  const restarted=new DebugView(explorer,view.context,view.vscode);
  assert.equal(restarted.settings().probeSelection,'user');
  assert.equal(restarted.settings().probeId,'ft2232');
  await restarted.sync();
  assert.ok(configs().find(managed).configFiles[0].endsWith('/ft2232.cfg'));
  await restarted.selectProbe('board-default');
  assert.equal(restarted.settings().probeId,'dap');
});

test('custom boards in a project use their local OpenOCD board script', async t => {
  const { root, write, board } = await fixture(t);
  const projectRoot = path.join(root, 'project');
  const customBoard = { name: 'my_board', soc: 'HPM5151', openocdProbe: 'cmsis_dap', directory: path.join(projectRoot, 'boards', 'my_board'), searchPath: path.join(projectRoot, 'boards') };
  await write('project/boards/my_board/my_board.yaml', 'board:\n  soc: HPM5151\n  device: HPM5151xPEx\n  openocd-soc: hpm5100\n  openocd-probe: cmsis_dap\n');
  await write('project/boards/my_board/my_board.cfg', '# custom board openocd config\n');
  const choices = await debugCatalog(root, projectRoot, [board, customBoard]);
  assert.equal(choices.defaults.my_board.boardConfig, '${workspaceFolder}/boards/my_board/my_board.cfg');
  assert.deepEqual(choices.defaults.my_board.configFiles.split('\n'), [
    path.join(root, 'boards/openocd/probes/cmsis_dap.cfg').replace(/\\/g, '/'),
    path.join(root, 'boards/openocd/soc/hpm5100.cfg').replace(/\\/g, '/'),
    '${workspaceFolder}/boards/my_board/my_board.cfg'
  ]);
  assert.ok(choices.boardFiles.includes('${workspaceFolder}/boards/my_board/my_board.cfg'));
});
