'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const { renderHtml } = require('../src/webview');
const { resolveExecutable, validateEnvironment } = require('../src/environment');
async function main() {
  const root=path.resolve(__dirname,'..');
  const output=path.join(root,'.preview');
  await fs.mkdir(output,{recursive:true});
  const values={
    HPM_SDK_BASE:process.argv[2]||process.env.HPM_SDK_BASE||'',
    GNURISCV_TOOLCHAIN_PATH:process.env.GNURISCV_TOOLCHAIN_PATH||'',
    CMAKE:await resolveExecutable('cmake',['cmake']), NINJA:await resolveExecutable('ninja',['ninja']),
    PYTHON3:await resolveExecutable(process.platform==='win32'?'python':'python3',['python3','python']),
    OPENOCD:await resolveExecutable('openocd',['openocd']), HPM_SDK_TOOLCHAIN_VARIANT:'gcc'
  };
  const checked=await validateEnvironment(values);
  for(const name of ['environment.css','messages.js','i18n.js','environment.js'])await fs.copyFile(path.join(root,'media',name),path.join(output,name));
  const shim=`const data=${JSON.stringify({values:checked.values,workspaceRoot:values.HPM_SDK_BASE,cmakeToolsInstalled:true})};\nconst checked=${JSON.stringify(checked)};\nwindow.acquireVsCodeApi=()=>({getState:()=>({}),setState:()=>{},postMessage:message=>{setTimeout(()=>{if(message.command==='ready'||message.command==='detect')window.dispatchEvent(new MessageEvent('message',{data:{type:'environment',...data}}));else if(message.command==='check')window.dispatchEvent(new MessageEvent('message',{data:{type:'validation',result:checked}}));else window.dispatchEvent(new MessageEvent('message',{data:{type:'error',message:'离线界面预览；请在 VS Code 中操作和保存。'}}));window.dispatchEvent(new MessageEvent('message',{data:{type:'busy',busy:false}}));},0);}});`;
  await fs.writeFile(path.join(output,'environment-host.js'),shim);
  const html=renderHtml({template:'environment.html',cssUri:'./environment.css',scriptUri:'./environment.js',cspSource:'file:',nonce:'environment-preview'}).replace('<script nonce="environment-preview" src="./environment.js">','<script nonce="environment-preview" src="./environment-host.js"></script><script nonce="environment-preview" src="./environment.js">');
  await fs.writeFile(path.join(output,'environment.html'),html);
  console.log(JSON.stringify({preview:path.join(output,'environment.html'),valid:checked.valid,errors:checked.errors}));
}
main().catch(error=>{console.error(error.message);process.exitCode=1;});
