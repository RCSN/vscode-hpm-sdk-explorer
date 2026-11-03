/* global acquireVsCodeApi */
'use strict';
const t = window.HpmI18n.t;
(() => {
  const api = acquireVsCodeApi();
  const fields = ['HPM_SDK_BASE','GNURISCV_TOOLCHAIN_PATH','CMAKE','NINJA','OPENOCD','PYTHON3','HPM_SDK_TOOLCHAIN_VARIANT'];
  const $ = id => document.getElementById(id);
  const savedDraft = api.getState();
  const draft = savedDraft?.values;
  const changedFields = new Set((savedDraft?.changedFields || []).filter(key => fields.includes(key)));
  function markChanged(key) { changedFields.add(key); if(key==='GNURISCV_TOOLCHAIN_PATH')changedFields.add('HPM_SDK_TOOLCHAIN_VARIANT'); }
  function resetToolEdits() { for(const key of [...changedFields])if(key!=='HPM_SDK_BASE')changedFields.delete(key); }
  let busy = false;
  let first = true;
  let autoSaveTimer;
  let toolchainTimer;
  function applyToolchain(toolchain) {
    if(!toolchain?.variant)return;
    $('HPM_SDK_TOOLCHAIN_VARIANT').value=toolchain.variant;
    for(const key of ['GNURISCV_TOOLCHAIN_PATH','HPM_SDK_TOOLCHAIN_VARIANT']){$(key).classList.remove('invalid');$('error-'+key).textContent='';}
  }
  function scheduleSave() {
    clearTimeout(autoSaveTimer);
    const missing=fields.filter(key => !$(key).value.trim());
    if(missing.length){for(const key of missing){$(key).classList.add('invalid');$('error-'+key).textContent=t("此项必填");}notice(t("请补齐 ")+missing.join('、')+t("，全部通过后会自动保存。"),'error');return;}
    autoSaveTimer = setTimeout(() => { if (busy) return; remember(); setBusy(true); notice(t("正在验证并自动保存…")); api.postMessage({ command: 'autoSave', values: values(), changedFields: [...changedFields] }); }, 1000);
  }
  function values() { return Object.fromEntries(fields.map(key => [key, $(key).value.trim()])); }
  function remember() { api.setState({ values: values(), changedFields: [...changedFields] }); }
  function fill(data) { for (const key of fields) $(key).value = data[key] || (key === 'HPM_SDK_TOOLCHAIN_VARIANT' ? 'gcc' : ''); }
  function notice(message, kind='') { $('notice').textContent=message; $('notice').className=kind; }
  function setBusy(value) { busy=value; if (value) { clearTimeout(autoSaveTimer); clearTimeout(toolchainTimer); } for(const element of document.querySelectorAll('button,input,select')) element.disabled=value; }
  function extension(installed) { $('extension-state').textContent=installed?t("CMake Tools 已安装"):t("尚未安装 CMake Tools，保存前请先安装。"); $('install-extension').hidden=installed; }
  for (const key of fields) $(key).addEventListener('input', () => { markChanged(key); $(key).classList.remove('invalid'); $('error-'+key).textContent=''; remember(); notice(t("正在等待输入完成，验证通过后自动保存。"));
    clearTimeout(toolchainTimer);
    if(key==='GNURISCV_TOOLCHAIN_PATH')toolchainTimer=setTimeout(()=>api.postMessage({command:'inspectToolchain',value:$(key).value,variant:$('HPM_SDK_TOOLCHAIN_VARIANT').value}),300);
    scheduleSave(); });
  for (const button of document.querySelectorAll('[data-field]')) button.addEventListener('click',()=>api.postMessage({command:'browse',field:button.dataset.field,value:$(button.dataset.field).value,variant:$('HPM_SDK_TOOLCHAIN_VARIANT').value}));
  for (const id of ['check','save']) $(id).addEventListener('click',()=>{if(busy)return; remember();setBusy(true);notice(id==='save'?t("正在检查并保存…"):t("正在检查工具路径和版本…"));api.postMessage({command:id,values:values(),changedFields:[...changedFields]});});
  $('reload-window').addEventListener('click',()=>{remember();api.postMessage({command:'reloadWindow',values:values(),changedFields:[...changedFields]});});
  $('cancel').addEventListener('click',()=>api.postMessage({command:'cancel'}));
  $('detect').addEventListener('click',()=>{setBusy(true);first=false;api.postMessage({command:'detect',values:values(),changedFields:[...changedFields]});});
  $('browse-package').addEventListener('click',()=>{setBusy(true);first=false;api.postMessage({command:'browsePackage',values:values(),changedFields:[...changedFields].filter(key=>key==='HPM_SDK_BASE')});});
  $('environment-package').addEventListener('change',()=>{if(!$('environment-package').value)return;resetToolEdits();setBusy(true);first=false;api.postMessage({command:'selectPackage',packageRoot:$('environment-package').value,values:values(),changedFields:[...changedFields]});});
  $('install-extension').addEventListener('click',()=>api.postMessage({command:'installCmakeTools',values:values(),changedFields:[...changedFields]}));
  window.addEventListener('message',event=>{
    const message=event.data;
    if(message.type==='busy')setBusy(message.busy);
    if(message.type==='environment') {
      if(message.resetToolOverrides)resetToolEdits();
      const packages=message.packages||[]; $('package-row').hidden=!packages.length; $('environment-package').replaceChildren();
      const placeholder=document.createElement('option');placeholder.value='';placeholder.textContent=t("请选择环境包");$('environment-package').append(placeholder);
      for(const value of packages){const option=document.createElement('option');option.value=value;option.textContent=value;$('environment-package').append(option);}
      $('environment-package').value=message.selectedPackage||'';
      for(const key of fields){$(key).classList.remove('invalid');$('error-'+key).textContent='';}
      fill(first&&draft&&changedFields.size?draft:message.values); first=false;extension(message.cmakeToolsInstalled);$('workspace').textContent=t("工作区：")+message.workspaceRoot;$('reload-window').hidden=!message.reloadRequired;if(message.reloadRequired)notice(message.message,'error');remember(); }
    if(message.type==='extension')extension(message.installed);
    if(message.type==='toolchain'&&message.input===$('GNURISCV_TOOLCHAIN_PATH').value&&message.preferred===$('HPM_SDK_TOOLCHAIN_VARIANT').value){applyToolchain(message.toolchain);remember();scheduleSave();}
    if(message.type==='browse') { markChanged(message.field); $(message.field).value=message.value;applyToolchain(message.toolchain);$(message.field).classList.remove('invalid');$('error-'+message.field).textContent='';remember();notice(t("正在验证所选路径…")); scheduleSave(); }
    if(message.type==='error')notice(message.message,'error');
    if(message.type==='validation') {
      if(message.initial&&changedFields.size){scheduleSave();return;}
      const result=message.result;
      applyToolchain(result.toolchain);if(result.toolchain?.variant)remember();
      $('reload-window').hidden=!result.reloadRequired;
      for(const key of fields) { const error=result.errors?.[key];$(key).classList.toggle('invalid',!!error);$('error-'+key).textContent=error||result.versions?.[key]||'';$('error-'+key).classList.toggle('error',!!error); }
      if(result.valid) { if(result.saved)changedFields.clear();fill(result.values);remember();notice(result.saved?result.message:t("环境检查通过，可以保存。"),result.saved?'saved':''); }
      else notice(result.errors?._global||result.errors?._extension||t("环境未就绪，请补齐或修正标红项目。全部通过后会自动保存。"),'error');
    }
  });
    api.postMessage({command:'ready'});
})();
