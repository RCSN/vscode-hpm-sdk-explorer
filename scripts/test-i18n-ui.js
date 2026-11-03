'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { spawn } = require('node:child_process');
const assert = require('node:assert/strict');
const { renderHtml } = require('../src/webview');

async function main() {
  const root = path.resolve(__dirname, '../.preview/i18n');
  await fs.mkdir(root, { recursive: true });
  for (const name of ['messages.js','i18n.js','main.js','main.css','debug.js','debug.css','environment.js','environment.css']) await fs.copyFile(path.join(__dirname, '../media', name), path.join(root, name));
  const fields = {HPM_SDK_BASE:'D:/project/hpm_sdk',GNURISCV_TOOLCHAIN_PATH:'D:/sdk_env/toolchains/gcc',CMAKE:'D:/sdk_env/tools/cmake/bin/cmake.exe',NINJA:'D:/sdk_env/tools/ninja/ninja.exe',PYTHON3:'D:/sdk_env/tools/python3/python.exe',OPENOCD:'D:/sdk_env/tools/openocd/openocd.exe',HPM_SDK_TOOLCHAIN_VARIANT:'gcc'};
  const sample = {id:'one',name:'master',displayName:'SPI/DMA/master',statusLabel:'SPI/DMA/master',title:'原文标题不应替代示例名称',relativePath:'samples/drivers/spi/dma/master',category:'drivers',compatibility:{status:'supported',reason:'SDK board check passed',excludedTargets:[]}};
  const fixtures = {
    main:{workspace:{name:'hpm_sdk',path:'D:/project/hpm_sdk'},samples:[sample],boards:[{name:'hpm5100evk',soc:'HPM5151'}],modes:[{name:'flash_xip',description:'Flash XIP'}],selection:{sampleId:'one',board:'hpm5100evk',memory:'flash_xip',buildType:'Debug'},favorites:[],recent:[],toolchain:fields.GNURISCV_TOOLCHAIN_PATH,buildDirectory:'D:/project/hpm_sdk/build',compatibilitySummary:{unsupported:0},message:'',busy:false,scanning:false,configured:true},
    environment:{values:fields,workspaceRoot:'D:/project/hpm_sdk',cmakeToolsInstalled:true,packages:['D:/sdk_env'],selectedPackage:'D:/sdk_env'},
    debug:{workspace:'D:/project/hpm_sdk',board:'hpm5100evk',revision:'same-revision',probeId:'jlink',probeSelection:'board',defaultProbeLabel:'CMSIS-DAP',followBoard:true,probeFile:'',launchName:'hpm_jlink_debug',cortexInstalled:true,openocdPath:fields.OPENOCD,buildExecutable:'${workspaceFolder}/build/output/demo.elf',warning:'',target:{soc:'HPM5151',device:'HPM5151xPEx',svdFile:'${workspaceFolder}/soc/HPM5151_svd.xml'},probes:[{id:'jlink',label:'J-Link',servertype:'jlink'},{id:'dap',label:'CMSIS-DAP',servertype:'openocd',file:'cmsis_dap.cfg'}],choices:{devices:['HPM5151xPEx'],svds:[],probes:[],socs:[],boardFiles:[]},values:{name:'hpm_jlink_debug',servertype:'jlink',request:'launch',executable:'${workspaceFolder}/build/output/demo.elf',device:'HPM5151xPEx',interface:'jtag',runToEntryPoint:'main'}}
  };
  const host = `const fixtures=${JSON.stringify(fixtures)};
window.previewMessages=[];
const page=document.body.dataset.testPage;
const stored=()=>{try{return JSON.parse(window.name||'{}');}catch{return {};}};
window.acquireVsCodeApi=()=>({getState:()=>stored()[page],setState:value=>{window.name=JSON.stringify({...stored(),[page]:value});},postMessage:message=>{
window.previewMessages.push(message);
if(message.command==='selectLanguage'){window.languageRequested=true;return;}
if(['ready','load'].includes(message.command))setTimeout(()=>{
const data=page==='main'?{type:'state',state:fixtures.main}:page==='debug'?{type:'model',model:fixtures.debug}:{type:'environment',...fixtures.environment};
window.dispatchEvent(new MessageEvent('message',{data}));
if(page==='environment')window.dispatchEvent(new MessageEvent('message',{data:{type:'validation',initial:true,result:{valid:true,values:fixtures.environment.values,errors:{}}}}));
window.dispatchEvent(new MessageEvent('message',{data:{type:'busy',busy:false}}));
},10);
}});`;
  await fs.writeFile(path.join(root,'host.js'),host);
  async function writePage(page,language) {
    const template=page==='main'?'index.html':`${page}.html`;
    const script=page==='main'?'main.js':`${page}.js`;
    const html=renderHtml({template,language,cssUri:`./${page==='main'?'main':page}.css`,scriptUri:`./${script}`,cspSource:'file:',nonce:'i18n-ui'})
      .replace('<body>',`<body data-test-page="${page}">`)
      .replace(`<script nonce="i18n-ui" src="./${script}">`,`<script nonce="i18n-ui" src="./host.js"></script><script nonce="i18n-ui" src="./${script}">`);
    await fs.writeFile(path.join(root,`${page}.html`),html);
  }
  const profile=await fs.mkdtemp(path.join(root,'profile-'));
  const browser=spawn(process.env.CHROME_PATH||'C:/Program Files/Google/Chrome/Application/chrome.exe',['--headless=new','--disable-gpu','--no-first-run','--no-default-browser-check','--remote-debugging-port=0',`--user-data-dir=${profile}`,'--window-size=1280,1400','about:blank'],{windowsHide:true,stdio:'ignore'});
  let socket;
  try {
    let port;
    for(let i=0;i<100;i++){port=(await fs.readFile(path.join(profile,'DevToolsActivePort'),'utf8').catch(()=>'' )).split(/\r?\n/)[0];if(port)break;await new Promise(resolve=>setTimeout(resolve,100));}
    assert.ok(port);
    const targets=await(await fetch(`http://127.0.0.1:${port}/json/list`)).json();
    socket=new WebSocket(targets.find(item=>item.type==='page').webSocketDebuggerUrl);
    await new Promise((resolve,reject)=>{socket.addEventListener('open',resolve,{once:true});socket.addEventListener('error',reject,{once:true});});
    let id=0;const pending=new Map();const errors=[];
    socket.addEventListener('message',event=>{const message=JSON.parse(event.data);if(message.method==='Runtime.exceptionThrown')errors.push(message.params.exceptionDetails.exception?.description||message.params.exceptionDetails.text);if(message.id){const promise=pending.get(message.id);pending.delete(message.id);message.error?promise.reject(new Error(message.error.message)):promise.resolve(message.result);}});
    const call=(method,params={})=>new Promise((resolve,reject)=>{const key=++id;pending.set(key,{resolve,reject});socket.send(JSON.stringify({id:key,method,params}));});
    const evaluate=async expression=>{const result=await call('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true});if(result.exceptionDetails)throw new Error(result.exceptionDetails.exception?.description||result.exceptionDetails.text);return result.result.value;};
    const waitFor=async expression=>{for(let i=0;i<100;i++){if(await evaluate(expression))return;await new Promise(resolve=>setTimeout(resolve,50));}throw new Error(`Timed out: ${expression}`);};
    await call('Runtime.enable');await call('Page.enable');
    const checks=[];
    for(const page of ['main','environment','debug']){
      await writePage(page,'zh-cn');
      await call('Page.navigate',{url:pathToFileURL(path.join(root,`${page}.html`)).href});
      await waitFor(`document.body?.dataset.testPage==='${page}'&&window.previewMessages?.length>0&&document.documentElement.lang==='zh-CN'`);
      await waitFor(page==='main'?"document.querySelector('.sample-title')?.textContent==='SPI/DMA/master'":page==='debug'?"document.getElementById('speed').disabled===false":"document.getElementById('CMAKE').value.includes('cmake.exe')");
      if(page==='environment')await evaluate("document.getElementById('NINJA').value='';document.getElementById('NINJA').dispatchEvent(new Event('input'))");
      if(page==='debug')await evaluate("document.getElementById('speed').value='1234';document.getElementById('speed').dispatchEvent(new Event('input',{bubbles:true}))");
      if(page==='main'){
        for(const flag of ['busy','scanning','checkingCompatibility']){
          await evaluate(`window.dispatchEvent(new MessageEvent('message',{data:{type:'state',state:{...fixtures.main,[${JSON.stringify(flag)}]:true}}}))`);
          assert.equal(await evaluate("document.querySelector('[data-command=selectLanguage]').disabled"),false,`language control stays available during ${flag}`);
          const count=await evaluate("window.previewMessages.filter(item=>item.command==='selectLanguage').length");
          await evaluate("document.querySelector('[data-command=selectLanguage]').click()");
          assert.equal(await evaluate("window.previewMessages.filter(item=>item.command==='selectLanguage').length"),count+1);
          assert.equal(await evaluate("window.previewMessages.findLast(item=>item.command==='selectLanguage').value"),'en');
        }
        await evaluate("window.dispatchEvent(new MessageEvent('message',{data:{type:'state',state:fixtures.main}}))");
        await evaluate("document.querySelector('[data-command=selectLanguage]').click()");
        await waitFor('window.languageRequested===true');
      }else assert.equal(await evaluate("document.querySelector('#language,[data-command=selectLanguage]')===null"),true,'secondary pages have no language switch');
      await writePage(page,'en');
      await call('Page.reload',{ignoreCache:true});
      await waitFor(`document.body?.dataset.testPage==='${page}'&&window.previewMessages?.length>0&&document.documentElement.lang==='en'`);
      await waitFor(page==='main'?"document.querySelector('.sample-title')?.textContent==='SPI/DMA/master'":page==='debug'?"document.getElementById('speed').value==='1234'":"document.getElementById('NINJA').value===''&&document.getElementById('error-NINJA').textContent.length>0");
      const remaining=await evaluate(`(()=>{const result=[];const walker=document.createTreeWalker(document.body,NodeFilter.SHOW_TEXT);let node;while(node=walker.nextNode()){if(node.parentElement.closest('script,style,#language,[data-command=selectLanguage]'))continue;if(/[\\u3400-\\u9fff]/.test(node.textContent))result.push(node.textContent);}for(const element of document.querySelectorAll('[title],[placeholder],[aria-label]'))for(const key of ['title','placeholder','aria-label']){const value=element.getAttribute(key)||'';if(/[\\u3400-\\u9fff]/.test(value))result.push(value);}return result;})()`);
      assert.deepEqual(remaining,[],`${page}: English static and dynamic UI`);
      if(page==='main')assert.equal(await evaluate("(()=>{const button=document.querySelector('[data-command=selectLanguage]');return button.scrollWidth<=button.clientWidth&&getComputedStyle(button).whiteSpace==='nowrap';})()"),true,'language label fits its button');
      assert.equal(await evaluate("window.previewMessages.some(item=>/build|configure|debug|autoSave|save/.test(item.command))"),false,`${page}: switching language must not trigger operations`);
      const screenshot=await call('Page.captureScreenshot',{captureBeyondViewport:true});await fs.writeFile(path.join(root,`${page}-en.png`),Buffer.from(screenshot.data,'base64'));
      await call('Emulation.setDeviceMetricsOverride',{width:420,height:900,deviceScaleFactor:1,mobile:false});
      assert.equal(await evaluate('document.documentElement.scrollWidth<=window.innerWidth'),true,`${page}: narrow English layout`);
      await call('Emulation.clearDeviceMetricsOverride');
      if(page==='main'){
        await evaluate("document.querySelector('[data-command=selectLanguage]').click()");
        assert.equal(await evaluate("window.previewMessages.findLast(item=>item.command==='selectLanguage').value"),'zh-cn','English interface button switches directly to Chinese');
      }
      checks.push(`${page}: Chinese/English labels, one global language entry, narrow layout and draft restoration`);
    }
    assert.deepEqual(errors,[]);
    await fs.writeFile(path.join(root,'report.json'),JSON.stringify({passed:true,checks},null,2));
    console.log(JSON.stringify({passed:true,checks}));
  }finally{socket?.close();browser.kill();}
}
main().catch(error=>{console.error(error);process.exitCode=1;});
