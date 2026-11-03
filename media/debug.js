/* global acquireVsCodeApi */
'use strict';
const t = window.HpmI18n.t;
const vscode = acquireVsCodeApi();
const fields = ['name', 'servertype', 'request', 'executable', 'device', 'interface', 'speed', 'runToEntryPoint', 'svdFile', 'serverpath', 'gdbPath', 'gdbTarget', 'serialNumber', 'configFiles', 'searchDir'];
const $ = id => document.getElementById(id);
let model;
let dirty = false;
let busy = true;
let creating = false;
let pending;
const post = (command, extra = {}) => vscode.postMessage({ command, ...extra });
const values = () => Object.fromEntries(fields.map(key => [key, $(key).value]));
const notice = (text, error = false) => { $('notice').textContent = text; $('notice').classList.toggle('error', error); };
const split = value => String(value || '').split(/\r?\n/).map(item => item.trim()).filter(Boolean);
const isCustom = () => creating || model?.probeId.startsWith('custom:');
function options(id, items, placeholder = '') {
  const element = $(id); element.replaceChildren();
  if (placeholder) element.append(new Option(placeholder, ''));
  for (const item of items) element.append(new Option(typeof item === 'string' ? item : item.label, typeof item === 'string' ? item : item.value));
}
function showServer() {
  const server = $('servertype').value;
  document.querySelectorAll('[data-servers]').forEach(node => { node.hidden = !node.dataset.servers.split(' ').includes(server); });
  $('custom-probe').hidden = !isCustom() || server !== 'openocd';
}
function controls() {
  const automatic = $('followBoard').checked;
  for (const key of ['executable', 'device', 'configFiles', 'svdFile', 'gdbPath']) $(key).readOnly = automatic;
  for (const id of ['probe-choice', 'soc-choice', 'board-choice']) $(id).disabled = busy || automatic;
  for (const button of document.querySelectorAll('[data-field]')) button.disabled = busy || automatic && ['executable','device','configFiles','svdFile','gdbPath'].includes(button.dataset.field);
  $('name').disabled = busy || !isCustom();
  $('servertype').disabled = busy || !isCustom();
}
function setBusy(value) {
  busy = value;
  document.querySelectorAll('button,input,select,textarea').forEach(node => { node.disabled = busy; });
  controls();
}
function remember() { vscode.setState({ workspace: model?.workspace, revision: model?.revision, values: values(), dirty, creating, followBoard: $('followBoard').checked, probeFile: $('probeFile').value }); }
function changed() { dirty = true; remember(); }
function fill(data) {
  for (const key of fields) $(key).value = data[key] || '';
  $('interface').value ||= 'jtag'; $('request').value ||= 'launch'; $('servertype').value ||= 'jlink';
  showServer(); controls();
}
function applyAutomatic() {
  const defaults = model.target || {};
  $('executable').value = model.buildExecutable;
  $('svdFile').value = defaults.svdFile || '';
  if ($('servertype').value === 'jlink') $('device').value = defaults.device || '';
  if ($('servertype').value === 'openocd') {
    const probe = model.probes.find(item => item.id === model.probeId);
    const probeFile = isCustom() ? $('probeFile').value : model.choices.probes.find(file => file.split('/').pop() === probe?.file);
    $('configFiles').value = [probeFile, defaults.socConfig, defaults.boardConfig].filter(Boolean).join('\n');
  }
}
function create() {
  creating = true;
  $('probe').value = '';
  $('followBoard').checked = true;
  $('probeFile').value = model.target.probeFile || '';
  fill({ ...model.values, name: t("自定义接口"), servertype: 'openocd', serverpath: model.openocdPath, request: 'launch', runToEntryPoint: 'main' });
  applyAutomatic(); controls();
  $('advanced').open = true;
  changed(); notice(t("填写自定义接口名称和参数后保存。"));
}
function confirm(action) {
  if (dirty) { pending = action; $('switch-prompt').hidden = false; $('probe').value = creating ? '' : model.probeSelection === 'board' ? 'board-default' : model.probeId; }
  else action();
}
window.addEventListener('message', event => {
  const message = event.data;
  if (message.type === 'busy') setBusy(message.busy);
  else if (message.type === 'model') {
    const persisted = vscode.getState();
    const restore = !model && persisted?.dirty && persisted.workspace === message.model.workspace && persisted.revision === message.model.revision;
    model = message.model;
    creating = false;
    options('probe', [{value:'board-default',label:t("板卡默认（{0}）", model.defaultProbeLabel || 'J-Link')}, ...model.probes.map(probe => ({ value: probe.id, label: probe.label + (probe.custom ? t("（自定义）") : '') }))]);
    $('probe').value = model.probeSelection === 'board' ? 'board-default' : model.probeId;
    options('devices', model.choices.devices); options('svds', model.choices.svds);
    for (const [id,key,title] of [['probe-choice','probes',t("选择探针…")],['soc-choice','socs',t("选择 SoC…")],['board-choice','boardFiles',t("选择板卡…")]]) options(id,model.choices[key].map(value=>({value,label:value.split('/').pop()})),title);
    $('followBoard').checked = restore ? persisted.followBoard : model.followBoard;
    $('probeFile').value = restore ? persisted.probeFile : model.probeFile || '';
    creating = restore ? persisted.creating : false;
    fill(restore ? persisted.values : model.values);
    dirty = !!restore;
    if (!restore) vscode.setState(null);
    $('board').textContent = t("当前板卡：{0}", model.board);
    $('launch-name').textContent = model.launchName;
    $('target-board').textContent = `${model.board} / ${model.target.soc || t("SoC 未声明")}`;
    $('target-device').textContent = model.target.device || t("未声明");
    $('target-files').textContent = [model.target.socConfig, model.target.boardConfig, model.target.svdFile].filter(Boolean).join('\n');
    $('workspace').textContent = model.workspace + '/.vscode/launch.json';
    $('extension').hidden = model.cortexInstalled;
    $('switch-prompt').hidden = true;
    notice(model.warning || (message.saved ? t("配置已保存。从左侧“运行和调试”启动 {0}。", model.launchName) : restore ? t("已恢复未保存的修改。") : t("芯片和板卡脚本自动跟随板卡。高级参数在下方展开配置。")), !!model.warning);
    if (model.createCustom) create();
    setBusy(busy);
  } else if (message.type === 'targetChanged') {
    if (dirty) notice(t("板卡或接口已改变，重新载入后再保存当前草稿。"), true);
    else if (model && !busy) { setBusy(true); post('load'); }
  } else if (message.type === 'browse') {
    if (['configFiles','searchDir'].includes(message.field)) $(message.field).value = [...new Set([...split($(message.field).value),message.value])].join('\n');
    else $(message.field).value = message.value;
    if (message.field === 'probeFile' && $('followBoard').checked) applyAutomatic();
    changed();
  } else if (message.type === 'error') notice(message.message, true);
  else if (message.type === 'installed') { model.cortexInstalled = message.installed; $('extension').hidden = message.installed; }
});
$('probe').addEventListener('change',()=> { const id=$('probe').value; confirm(()=>{setBusy(true);post('selectProbe',{id});}); });
$('new').addEventListener('click',()=>confirm(create));
$('reload').addEventListener('click',()=>confirm(()=>{setBusy(true);post('load');}));
$('discard').addEventListener('click',()=>{dirty=false;$('switch-prompt').hidden=true;const action=pending;pending=undefined;action?.();});
$('keep').addEventListener('click',()=>{pending=undefined;$('switch-prompt').hidden=true;});
$('form').addEventListener('input',changed);
$('followBoard').addEventListener('change',()=>{if($('followBoard').checked)applyAutomatic();controls();changed();});
$('servertype').addEventListener('change',()=>{ $('serverpath').value=$('servertype').value==='openocd'?model.openocdPath:'';showServer();if($('followBoard').checked)applyAutomatic();changed();});
$('board-defaults').addEventListener('click',()=>{$('followBoard').checked=true;applyAutomatic();controls();changed();});
$('build-elf').addEventListener('click',()=>{$('executable').value=model.buildExecutable;changed();});
for(const [id,key] of [['probe-choice','probes'],['soc-choice','socs'],['board-choice','boardFiles']]) $(id).addEventListener('change',()=>{if(!$(id).value)return;$('configFiles').value=[...split($('configFiles').value).filter(file=>!model.choices[key].includes(file)),$(id).value].join('\n');changed();});
document.querySelectorAll('[data-field]').forEach(button=>button.addEventListener('click',()=>{setBusy(true);post('browse',{field:button.dataset.field,value:$(button.dataset.field).value});}));
$('form').addEventListener('submit',event=>{event.preventDefault();if(!$('form').reportValidity())return;setBusy(true);post('save',{values:values(),revision:model.revision,probeId:model.probeId,originalName:model.originalName,createCustom:creating,followBoard:$('followBoard').checked,probeFile:$('probeFile').value});});
$('install').addEventListener('click',()=>{setBusy(true);post('installCortex');});
setBusy(true);post('ready');
