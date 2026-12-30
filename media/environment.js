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
  let explicitVariant = savedDraft?.explicitVariant === true;
  let autoSaveTimer;
  let toolchainTimer;
  function applyToolchain(toolchain, values) {
    if(!toolchain?.variant)return;
    $('HPM_SDK_TOOLCHAIN_VARIANT').value=toolchain.variant;
    if(toolchain.autoSelected&&values?.GNURISCV_TOOLCHAIN_PATH)$('GNURISCV_TOOLCHAIN_PATH').value=values.GNURISCV_TOOLCHAIN_PATH;
    for(const key of ['GNURISCV_TOOLCHAIN_PATH','HPM_SDK_TOOLCHAIN_VARIANT']){$(key).classList.remove('invalid');$('error-'+key).textContent='';}
  }
  function scheduleSave() {
    clearTimeout(autoSaveTimer);
    const missing=fields.filter(key => !$(key).value.trim());
    if(missing.length){for(const key of missing){$(key).classList.add('invalid');$('error-'+key).textContent=t("此项必填");}updateDownloads();notice(t("请补齐 ")+missing.join('、')+t("，全部通过后会自动保存。"),'error');return;}
    autoSaveTimer = setTimeout(() => { if (busy) return; remember(); setBusy(true); notice(t("正在验证并自动保存…")); api.postMessage({ command: 'autoSave', ...payload() }); }, 1000);
  }
  function values() { return Object.fromEntries(fields.map(key => [key, $(key).value.trim()])); }
  function payload() { return { values: values(), changedFields: [...changedFields], strictVariant: explicitVariant }; }
  function remember() { api.setState({ values: values(), changedFields: [...changedFields], explicitVariant }); }
  function fill(data) { for (const key of fields) $(key).value = data[key] || (key === 'HPM_SDK_TOOLCHAIN_VARIANT' ? 'gcc' : ''); }
  function notice(message, kind='') { $('notice').textContent=message; $('notice').className=kind; }
  function setBusy(value) { busy=value; if (value) { clearTimeout(autoSaveTimer); clearTimeout(toolchainTimer); } for(const element of document.querySelectorAll('button,input,select')) element.disabled=value; }
  function extensionState(list) {
    if(!Array.isArray(list)||!list.length)return;
    $('extension-state').textContent=t("依赖插件：")+list.map(item=>`${item.label}${item.installed?t("已安装"):t("未安装")}`).join(' · ');
    $('install-extension').hidden=list.every(item=>item.installed);
  }
  let downloadAvailability={};
  function updateDownloads() {
    let any=false;
    const variantMissing=$('HPM_SDK_TOOLCHAIN_VARIANT').classList.contains('invalid');
    for(const button of document.querySelectorAll('[data-download]')) {
      const key=button.dataset.download;
      const available=Boolean(downloadAvailability&&downloadAvailability[key]);
      const missing=!$(key).value.trim()||$(key).classList.contains('invalid')||(key==='GNURISCV_TOOLCHAIN_PATH'&&variantMissing);
      button.hidden=!(available&&missing);
      if(!button.hidden)any=true;
    }
    $('download-missing').hidden=!any;
  }
  function downloads(list) { downloadAvailability=list||{}; updateDownloads(); }
  function megabytes(bytes) { return (Number(bytes||0)/1048576).toFixed(1); }
  $('HPM_SDK_TOOLCHAIN_VARIANT').addEventListener('change', () => { explicitVariant = true; });
  for (const key of fields) $(key).addEventListener('input', () => { if(key==='GNURISCV_TOOLCHAIN_PATH')explicitVariant=false; markChanged(key); $(key).classList.remove('invalid'); $('error-'+key).textContent=''; updateDownloads(); remember(); notice(t("正在等待输入完成，验证通过后自动保存。"));
    clearTimeout(toolchainTimer);
    if(key==='GNURISCV_TOOLCHAIN_PATH')toolchainTimer=setTimeout(()=>api.postMessage({command:'inspectToolchain',value:$(key).value,variant:$('HPM_SDK_TOOLCHAIN_VARIANT').value}),300);
    scheduleSave(); });
  for (const button of document.querySelectorAll('[data-field]')) button.addEventListener('click',()=>api.postMessage({command:'browse',field:button.dataset.field,value:$(button.dataset.field).value,variant:$('HPM_SDK_TOOLCHAIN_VARIANT').value}));
  for (const id of ['check','save']) $(id).addEventListener('click',()=>{if(busy)return; remember();setBusy(true);notice(id==='save'?t("正在检查并保存…"):t("正在检查工具路径和版本…"));api.postMessage({command:id,...payload()});});
  $('reload-window').addEventListener('click',()=>{remember();api.postMessage({command:'reloadWindow',...payload()});});
  $('cancel').addEventListener('click',()=>api.postMessage({command:'cancel'}));
  $('detect').addEventListener('click',()=>{setBusy(true);first=false;api.postMessage({command:'detect',...payload()});});
  $('browse-package').addEventListener('click',()=>{setBusy(true);first=false;api.postMessage({command:'browsePackage',...payload(),changedFields:[...changedFields].filter(key=>key==='HPM_SDK_BASE')});});
  $('environment-package').addEventListener('change',()=>{if(!$('environment-package').value)return;resetToolEdits();setBusy(true);first=false;api.postMessage({command:'selectPackage',packageRoot:$('environment-package').value,...payload()});});
  $('install-extension').addEventListener('click',()=>{if(busy)return;remember();setBusy(true);notice(t("正在安装依赖插件…"));api.postMessage({command:'installDependencies',...payload()});});
  for (const button of document.querySelectorAll('[data-download]')) button.addEventListener('click',()=>{if(busy)return;remember();setBusy(true);notice(t("请在弹出的输入框中确认安装目录，然后开始下载。"));api.postMessage({command:'download',field:button.dataset.download,...payload()});});
  $('create-project').addEventListener('click',()=>{if(busy)return;remember();api.postMessage({command:'createProject'});});
  $('download-missing').addEventListener('click',()=>{
    if(busy)return;
    const variantMissing=$('HPM_SDK_TOOLCHAIN_VARIANT').classList.contains('invalid');
    const targets=fields.filter(key=>{const button=document.querySelector(`[data-download="${key}"]`);return button&&!button.hidden&&(!$(key).value.trim()||$(key).classList.contains('invalid')||(key==='GNURISCV_TOOLCHAIN_PATH'&&variantMissing));});
    if(!targets.length){notice(t("没有可自动下载的缺失工具。"),'error');return;}
    remember();setBusy(true);notice(t("请在弹出的输入框中确认安装根目录，然后开始下载。"));api.postMessage({command:'downloadMissing',fields:targets,...payload()});
  });
  window.addEventListener('message',event=>{
    const message=event.data;
    if(message.type==='busy')setBusy(message.busy);
    if(message.type==='environment') {
      if(message.resetToolOverrides){resetToolEdits();explicitVariant=false;}
      const packages=message.packages||[]; $('package-row').hidden=!packages.length; $('environment-package').replaceChildren();
      const placeholder=document.createElement('option');placeholder.value='';placeholder.textContent=t("请选择环境包");$('environment-package').append(placeholder);
      for(const value of packages){const option=document.createElement('option');option.value=value;option.textContent=value;$('environment-package').append(option);}
      $('environment-package').value=message.selectedPackage||'';
      for(const key of fields){$(key).classList.remove('invalid');$('error-'+key).textContent='';}
      fill(first&&draft&&changedFields.size?draft:message.values); first=false;extensionState(message.extensions);downloads(message.downloads);$('workspace').textContent=t("工作区：")+message.workspaceRoot;$('reload-window').hidden=!message.reloadRequired;if(message.reloadRequired)notice(message.message,'error');remember(); }
    if(message.type==='extensions')extensionState(message.extensions);
    if(message.type==='toolchain'&&message.input===$('GNURISCV_TOOLCHAIN_PATH').value&&message.preferred===$('HPM_SDK_TOOLCHAIN_VARIANT').value){applyToolchain(message.toolchain);remember();scheduleSave();}
    if(message.type==='browse') { if(message.field==='GNURISCV_TOOLCHAIN_PATH')explicitVariant=false; markChanged(message.field); $(message.field).value=message.value;applyToolchain(message.toolchain);$(message.field).classList.remove('invalid');$('error-'+message.field).textContent='';updateDownloads();remember();notice(t("正在验证所选路径…")); scheduleSave(); }
    if(message.type==='error')notice(message.message,'error');
    if(message.type==='notice')notice(message.message);
    if(message.type==='downloadProgress') {
      if(message.phase==='download') {
        if(message.total)notice(t("正在下载 {0}：{1}%（{2} / {3} MB）",message.field,Math.min(100,Math.floor(message.received/message.total*100)),megabytes(message.received),megabytes(message.total)));
        else notice(t("正在下载 {0}：{1} MB",message.field,megabytes(message.received)));
      } else if(message.phase==='extract') notice(message.processed===undefined?t("正在解压 {0}…",message.field):t("正在解压 {0}：已处理 {1} MB",message.field,megabytes(message.processed)));
      else if(message.phase==='libraries') notice(t("正在补齐 {0} 的运行库…",message.field));
      else if(message.phase==='resolve') notice(t("正在获取工具链下载信息…"));
      else if(message.phase==='install') notice(message.percent===undefined?t("正在安装 ZCC 工具链…"):t("正在安装 ZCC 工具链：{0}%",message.percent));
    }
    if(message.type==='downloadGuide') notice(message.message);
    if(message.type==='downloadDone') {
      markChanged(message.field);$(message.field).value=message.value;
      if(message.field==='GNURISCV_TOOLCHAIN_PATH'){explicitVariant=false;if(message.variant)$('HPM_SDK_TOOLCHAIN_VARIANT').value=message.variant;}
      $(message.field).classList.remove('invalid');$('error-'+message.field).textContent='';updateDownloads();
      remember();notice(message.existing?t("已检测到已安装的 ZCC：{0}，正在验证并自动保存…",message.value):t("已安装到 {0}，正在验证并自动保存…",message.destination||message.value));scheduleSave();
    }
    if(message.type==='downloadError')notice(message.message,'error');
    if(message.type==='validation') {
      if(message.initial&&changedFields.size){scheduleSave();return;}
      const result=message.result;
      applyToolchain(result.toolchain,result.values);if(result.toolchain?.variant)remember();
      $('reload-window').hidden=!result.reloadRequired;
      for(const key of fields) { const error=result.errors?.[key];$(key).classList.toggle('invalid',!!error);$('error-'+key).textContent=error||result.versions?.[key]||'';$('error-'+key).classList.toggle('error',!!error); }
      if(result.valid) { if(result.saved){changedFields.clear();explicitVariant=false;}fill(result.values);remember();notice(result.saved?result.message:t("环境检查通过，可以保存。"),result.saved?'saved':''); }
      else notice(result.errors?._global||result.errors?._extension||result.errors?.HPM_SDK_TOOLCHAIN_VARIANT||t("环境未就绪，请补齐或修正标红项目。全部通过后会自动保存。"),'error');
      updateDownloads();
    }
  });
    api.postMessage({command:'ready'});
})();
