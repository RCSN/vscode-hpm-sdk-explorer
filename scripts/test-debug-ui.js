'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { spawn } = require('node:child_process');
const assert = require('node:assert/strict');

async function main() {
  const root = path.resolve(__dirname, '../.preview');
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
    await call('Page.navigate', { url: pathToFileURL(path.join(root, 'debug.html')).href });
    for (let i = 0; i < 60; i++) {
      if (await evaluate("document.getElementById('name')?.value === 'hpm_jlink_debug'")) break;
      await new Promise(resolve => setTimeout(resolve, 100));
    }

    const checks = [];
    assert.equal(await evaluate("document.getElementById('device').value"), 'HPM5361xCBx');
    assert.equal(await evaluate("document.getElementById('advanced').open"), false);
    assert.equal(await evaluate("document.getElementById('start')"), null);
    assert.equal(await evaluate("document.getElementById('save').disabled"), false);
    assert.equal(await evaluate("document.getElementById('device').readOnly"), true);
    checks.push('automatic board target loads with advanced fields collapsed and no start button');
    const screenshot = await call('Page.captureScreenshot', { captureBeyondViewport: true });
    await fs.writeFile(path.join(root, 'debug.png'), Buffer.from(screenshot.data, 'base64'));
    await evaluate("document.getElementById('probe').value='dap';document.getElementById('probe').dispatchEvent(new Event('change'))");
    for(let i=0;i<50;i++) {
      if(await evaluate("document.getElementById('servertype').value==='openocd'")) break;
      await new Promise(resolve=>setTimeout(resolve,50));
    }
    const configs=await evaluate("document.getElementById('configFiles').value");
    assert.match(configs,/probes\/cmsis_dap.cfg\n.*soc\/hpm5300.cfg\n.*boards\/hpm5300evk.cfg/);
    assert.equal(await evaluate("document.getElementById('servertype').disabled"),true);
    assert.equal(await evaluate("document.getElementById('launch-name').textContent"),'hpm_cmsis_dap_debug');
    checks.push('interface selection updates ordered probe and board configuration without a start action');
    await evaluate("document.getElementById('probe').value='board-default';document.getElementById('probe').dispatchEvent(new Event('change'))");
    for(let i=0;i<50;i++) {
      if(await evaluate("document.getElementById('launch-name').textContent==='hpm_ft2232_debug'")) break;
      await new Promise(resolve=>setTimeout(resolve,50));
    }
    assert.equal(await evaluate("document.getElementById('probe').value"),'board-default');
    checks.push('board-default option restores the YAML probe instead of a previous manual selection');
    await evaluate("document.getElementById('new').click()");
    assert.equal(await evaluate("document.getElementById('advanced').open"),true);
    assert.equal(await evaluate("document.getElementById('name').disabled"),false);
    await evaluate("document.getElementById('name').value='My custom probe';document.getElementById('name').dispatchEvent(new Event('input',{bubbles:true}));document.getElementById('probeFile').value='custom-probe.cfg'");
    await evaluate("document.getElementById('reload').click()");
    assert.equal(await evaluate("document.getElementById('switch-prompt').hidden"),false);
    await evaluate("document.getElementById('keep').click()");
    checks.push('custom interfaces expose advanced settings and protect unsaved drafts');
    await evaluate("document.getElementById('save').click()");
    await new Promise(resolve=>setTimeout(resolve,100));
    const saved=await evaluate("window.previewMessages.findLast(message=>message.command==='save')");
    assert.equal(saved.values.name,'My custom probe');
    assert.equal(saved.createCustom,true);
    assert.equal(saved.followBoard,true);
    assert.equal(saved.probeFile,'custom-probe.cfg');
    assert.equal(saved.revision,'preview');
    assert.equal(await evaluate("window.previewMessages.some(message=>/start/i.test(message.command))"),false);
    checks.push('saving sends a custom probe with automatic board following and never requests debug start');
    await call('Emulation.setDeviceMetricsOverride', { width: 420, height: 900, deviceScaleFactor: 1, mobile: false });
    assert.equal(await evaluate('document.documentElement.scrollWidth <= window.innerWidth'), true);
    checks.push('narrow panel has no horizontal overflow');
    assert.deepEqual(errors, []);
    await fs.writeFile(path.join(root, 'debug-ui-report.json'), JSON.stringify({ passed: true, checks }, null, 2));
    console.log(JSON.stringify({ passed: true, checks }));
  } finally { socket?.close(); browser.kill(); }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
