'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { spawn } = require('node:child_process');
const { renderHtml } = require('../src/webview');
const assert = require('node:assert/strict');

async function main() {
  const root = path.resolve(__dirname, '../.preview');
  await fs.mkdir(root, { recursive: true });
  for (const name of ['environment.css', 'messages.js', 'i18n.js', 'environment.js']) await fs.copyFile(path.join(__dirname, '../media', name), path.join(root, name));
  const host = `
const complete={HPM_SDK_BASE:'D:/project/hpm_sdk',GNURISCV_TOOLCHAIN_PATH:'D:/sdk_env/toolchains/gcc',CMAKE:'D:/sdk_env/tools/cmake/bin/cmake.exe',NINJA:'D:/sdk_env/tools/ninja/ninja.exe',PYTHON3:'D:/sdk_env/tools/python3/python.exe',OPENOCD:'D:/sdk_env/tools/openocd/openocd.exe',HPM_SDK_TOOLCHAIN_VARIANT:'gcc'};
window.previewMessages=[];
window.previewSaved=[];
const send=data=>window.dispatchEvent(new MessageEvent('message',{data}));
const toolchainFor=(value,preferred)=>({root:value,variant:/zcc/i.test(value)?'zcc':/andes.*llvm/i.test(value)?'nds-llvm':/andes/i.test(value)?'nds-gcc':'gcc'});
const model=values=>({type:'environment',values,packages:['D:/sdk_env','D:/sdk_env_second'],selectedPackage:'D:/sdk_env',workspaceRoot:'D:/project/hpm_sdk',cmakeToolsInstalled:true});
window.acquireVsCodeApi=()=>({getState:()=>({}),setState:()=>{},postMessage:message=>{
window.previewMessages.push(message);
setTimeout(()=>{
if(message.command==='inspectToolchain')send({type:'toolchain',input:message.value,preferred:message.variant,toolchain:toolchainFor(message.value,message.variant)});
else if(message.command==='ready'){send(model({...complete,OPENOCD:''}));send({type:'validation',result:{valid:false,errors:{OPENOCD:'找不到 OpenOCD，请补齐。'}}});}
else if(message.command==='autoSave'||message.command==='save'){
const toolchain=toolchainFor(message.values.GNURISCV_TOOLCHAIN_PATH,message.values.HPM_SDK_TOOLCHAIN_VARIANT);message.values.HPM_SDK_TOOLCHAIN_VARIANT=toolchain.variant;
const valid=Object.values(message.values).every(Boolean)&&!message.values.OPENOCD.includes('missing');
if(valid)window.previewSaved.push(message.values);
send({type:'validation',result:{valid,values:message.values,toolchain,errors:valid?{}:{OPENOCD:'找不到 OpenOCD'},saved:valid,message:'SDK 环境已自动保存。'}});
}
else if(message.command==='detect'||message.command==='selectPackage'){
const values={...complete};if(message.packageRoot)for(const key of ['GNURISCV_TOOLCHAIN_PATH','CMAKE','NINJA','PYTHON3','OPENOCD'])values[key]=values[key].replace('D:/sdk_env',message.packageRoot);
window.previewSaved.push(values);send({...model(values),selectedPackage:message.packageRoot||'D:/sdk_env'});send({type:'validation',result:{valid:true,values,errors:{},saved:true,message:'SDK 环境已自动检测并保存。'}});
}
else if(message.command==='browse'){const value=message.field==='GNURISCV_TOOLCHAIN_PATH'?'D:/Terapines/ZCC/4.1.5':complete[message.field];send({type:'browse',field:message.field,value,toolchain:message.field==='GNURISCV_TOOLCHAIN_PATH'?toolchainFor(value,message.variant):null});}
send({type:'busy',busy:false});
},10);}});
`;
  await fs.writeFile(path.join(root, 'environment-ui-host.js'), host);
  const html = renderHtml({ template: 'environment.html', cssUri: './environment.css', scriptUri: './environment.js', cspSource: 'file:', nonce: 'env-ui' }).replace('<script nonce="env-ui" src="./environment.js">', '<script nonce="env-ui" src="./environment-ui-host.js"></script><script nonce="env-ui" src="./environment.js">');
  await fs.writeFile(path.join(root, 'environment-ui.html'), html);
  const profile = await fs.mkdtemp(path.join(root, 'ui-profile-'));
  const browser = spawn(process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe', ['--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--window-size=1180,1600', 'about:blank'], { windowsHide: true, stdio: 'ignore' });
  let socket;
  try {
    let port;
    for (let i = 0; i < 100; i++) {
      port = (await fs.readFile(path.join(profile, 'DevToolsActivePort'), 'utf8').catch(() => '')).split('\n')[0];
      if (port) break;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.ok(port, 'browser exposes DevTools');
    const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
    socket = new WebSocket(targets.find(target => target.type === 'page').webSocketDebuggerUrl);
    await new Promise((resolve, reject) => { socket.addEventListener('open', resolve, { once: true }); socket.addEventListener('error', reject, { once: true }); });
    let id = 0;
    const pending = new Map();
    const errors = [];
    socket.addEventListener('message', event => {
      const message = JSON.parse(event.data);
      if (message.method === 'Runtime.exceptionThrown') errors.push(message.params.exceptionDetails.text + ': ' + message.params.exceptionDetails.exception?.description);
      if (message.id) { const promise = pending.get(message.id); pending.delete(message.id); if (message.error) promise.reject(new Error(message.error.message)); else promise.resolve(message.result); }
    });
    const call = (method, params = {}) => new Promise((resolve, reject) => { const key = ++id; pending.set(key, { resolve, reject }); socket.send(JSON.stringify({ id: key, method, params })); });
    const evaluate = async expression => {
      const result = await call('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
      if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
      return result.result.value;
    };
    await call('Runtime.enable');
    await call('Page.enable');
    await call('Page.navigate', { url: pathToFileURL(path.join(root, 'environment-ui.html')).href });
    async function waitFor(expression) {
      for (let i = 0; i < 100; i++) { if (await evaluate(expression)) return; await new Promise(resolve => setTimeout(resolve, 50)); }
      throw new Error(`Timed out: ${expression}`);
    }
    await waitFor("document.getElementById('error-OPENOCD')?.textContent.includes('找不到')");
    const checks = [];
    assert.equal(await evaluate("document.getElementById('OPENOCD').classList.contains('invalid')"), true);
    assert.equal(await evaluate('window.previewSaved.length'), 0);
    checks.push('missing OpenOCD is highlighted and no incomplete environment is saved');
    await evaluate("document.querySelector('[data-field=OPENOCD]').click()");
    await waitFor('window.previewSaved.length===1');
    assert.match(await evaluate("document.getElementById('notice').textContent"), /自动保存/);
    assert.deepEqual(await evaluate("window.previewMessages.findLast(message=>message.command==='autoSave').changedFields"), ['OPENOCD']);
    checks.push('browsing the final required item saves only that field as a user choice');
    await evaluate("document.getElementById('OPENOCD').value='';document.getElementById('OPENOCD').dispatchEvent(new Event('input'))");
    await new Promise(resolve => setTimeout(resolve, 1200));
    assert.equal(await evaluate('window.previewSaved.length'), 1);
    assert.equal(await evaluate("document.getElementById('error-OPENOCD').textContent"), '此项必填');
    checks.push('clearing a required field prompts immediately and never schedules a save');
    await evaluate("document.getElementById('OPENOCD').value='D:/missing.exe';document.getElementById('OPENOCD').dispatchEvent(new Event('input'))");
    await waitFor("document.getElementById('error-OPENOCD').textContent.includes('找不到')");
    assert.equal(await evaluate('window.previewSaved.length'), 1);
    checks.push('invalid complete input reports validation failure without saving');
    await evaluate("document.getElementById('detect').click()");
    await waitFor('window.previewSaved.length===2');
    assert.equal(await evaluate("document.getElementById('package-row').hidden"), false);
    await evaluate("document.getElementById('detect').click()");
    await waitFor('window.previewSaved.length===3');
    assert.deepEqual(await evaluate("window.previewMessages.findLast(message=>message.command==='detect').changedFields"), []);
    await evaluate("document.getElementById('environment-package').value='D:/sdk_env_second';document.getElementById('environment-package').dispatchEvent(new Event('change'))");
    await waitFor('window.previewSaved.length===4');
    assert.deepEqual(await evaluate("window.previewMessages.findLast(message=>message.command==='selectPackage').changedFields"), []);
    assert.ok((await evaluate("document.getElementById('CMAKE').value")).includes('sdk_env_second'));
    checks.push('automatic detection and package selection fill and save the chosen tools');
    await evaluate("document.getElementById('GNURISCV_TOOLCHAIN_PATH').value='D:/Andes/llvm';document.getElementById('GNURISCV_TOOLCHAIN_PATH').dispatchEvent(new Event('input'))");
    await waitFor("document.getElementById('HPM_SDK_TOOLCHAIN_VARIANT').value==='nds-llvm'");
    await waitFor('window.previewSaved.length===5');
    assert.deepEqual(await evaluate("window.previewMessages.findLast(message=>message.command==='autoSave').changedFields"), ['GNURISCV_TOOLCHAIN_PATH', 'HPM_SDK_TOOLCHAIN_VARIANT']);
    assert.equal(await evaluate('window.previewSaved.at(-1).HPM_SDK_TOOLCHAIN_VARIANT'), 'nds-llvm');
    checks.push('typing an Andes LLVM directory updates the variant before automatic saving');
    await evaluate("document.getElementById('error-GNURISCV_TOOLCHAIN_PATH').textContent='old GCC-only error';document.getElementById('GNURISCV_TOOLCHAIN_PATH').classList.add('invalid');document.querySelector('[data-field=GNURISCV_TOOLCHAIN_PATH]').click()");
    await waitFor("document.getElementById('HPM_SDK_TOOLCHAIN_VARIANT').value==='zcc'");
    assert.equal(await evaluate("document.getElementById('GNURISCV_TOOLCHAIN_PATH').classList.contains('invalid')"), false);
    await waitFor('window.previewSaved.length===6');
    assert.deepEqual(await evaluate("window.previewMessages.findLast(message=>message.command==='autoSave').changedFields"), ['GNURISCV_TOOLCHAIN_PATH', 'HPM_SDK_TOOLCHAIN_VARIANT']);
    assert.equal(await evaluate('window.previewSaved.at(-1).HPM_SDK_TOOLCHAIN_VARIANT'), 'zcc');
    checks.push('browsing to ZCC clears stale GCC errors and saves the matching zcc variant');

    const screenshot = await call('Page.captureScreenshot', { captureBeyondViewport: true });
    await fs.writeFile(path.join(root, 'environment.png'), Buffer.from(screenshot.data, 'base64'));
    await call('Emulation.setDeviceMetricsOverride', { width: 420, height: 900, deviceScaleFactor: 1, mobile: false });
    assert.equal(await evaluate('document.documentElement.scrollWidth <= window.innerWidth'), true);
    assert.equal(await evaluate("window.previewMessages.some(message=>/start|build|configure/i.test(message.command))"), false);
    checks.push('narrow layout fits and environment actions never request builds or debug sessions');
    assert.deepEqual(errors, []);
    await fs.writeFile(path.join(root, 'environment-ui-report.json'), JSON.stringify({ passed: true, checks }, null, 2));
    console.log(JSON.stringify({ passed: true, checks }));
  } finally { socket?.close(); browser.kill(); }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
