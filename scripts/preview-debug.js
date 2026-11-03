'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const { renderHtml } = require('../src/webview');
const { scanBoards } = require('../src/catalog');
const { debugCatalog, valuesFromConfig } = require('../src/debug-configuration');
const { PROBES, automaticConfig } = require('../src/debug-probes');
async function main() {
  const sdk = path.resolve(process.argv[2] || '../..');
  const output = path.resolve(__dirname, '../.preview');
  await fs.mkdir(output, { recursive: true });
  const { boards } = await scanBoards(sdk);
  const choices = await debugCatalog(sdk, sdk, boards);
  const target = choices.defaults.hpm5300evk;
  const model = {
    choices, originalName: '', probes: PROBES, probeId: 'jlink', probeSelection: 'user', defaultProbeLabel: 'FT2232', followBoard: true, probeFile: '', target,
    launchName: 'hpm_jlink_debug', board: 'hpm5300evk', workspace: sdk, revision: 'preview', cortexInstalled: true, buildExecutable: '${workspaceFolder}/build/output/demo.elf',
    values: valuesFromConfig(automaticConfig({ name: 'hpm_jlink_debug', type: 'cortex-debug', request: 'launch', servertype: 'jlink', interface: 'jtag', runToEntryPoint: 'main' }, { probe: PROBES[0], defaults: target, choices, workspaceRoot: sdk, sdkRoot: sdk, executable: '${workspaceFolder}/build/output/demo.elf' }))
  };
  for (const name of ['debug.css', 'messages.js', 'i18n.js', 'debug.js']) await fs.copyFile(path.resolve(__dirname, '../media', name), path.join(output, name));
  const shim = `const previewModel = ${JSON.stringify(model)};
window.previewMessages=[];
window.acquireVsCodeApi=()=>({getState:()=>null,setState:()=>{},postMessage:message=>setTimeout(()=>{
  window.previewMessages.push(message);
  if(message.command==='selectProbe') {
    previewModel.probeSelection=message.id==='board-default'?'board':'user';
    previewModel.probeId=message.id==='board-default'?'ft2232':message.id;
    previewModel.launchName='hpm_'+(previewModel.probeId==='dap'?'cmsis_dap':previewModel.probeId)+'_debug';
    previewModel.values.name=previewModel.launchName;
    const probe=previewModel.probes.find(item=>item.id===previewModel.probeId);
    previewModel.values.servertype=probe.servertype;
    previewModel.values.configFiles=probe.file?[previewModel.choices.probes.find(file=>file.split('/').pop()===probe.file),previewModel.target.socConfig,previewModel.target.boardConfig].join('\\n'):'';
    window.dispatchEvent(new MessageEvent('message',{data:{type:'model',model:previewModel,saved:true}}));
  } else if(message.command==='ready'||message.command==='load')window.dispatchEvent(new MessageEvent('message',{data:{type:'model',model:previewModel}}));
  else window.dispatchEvent(new MessageEvent('message',{data:{type:'error',message:'离线预览，请在 VS Code 中保存。'}}));
  window.dispatchEvent(new MessageEvent('message',{data:{type:'busy',busy:false}}));
},0)});`;
  await fs.writeFile(path.join(output, 'debug-host.js'), shim);
  const html = renderHtml({ template: 'debug.html', cssUri: './debug.css', scriptUri: './debug.js', cspSource: 'file:', nonce: 'debug-preview' }).replace('<script nonce="debug-preview" src="./debug.js">', '<script nonce="debug-preview" src="./debug-host.js"></script><script nonce="debug-preview" src="./debug.js">');
  await fs.writeFile(path.join(output, 'debug.html'), html);
  console.log(path.join(output, 'debug.html'));
}
main().catch(error => { console.error(error); process.exitCode = 1; });
