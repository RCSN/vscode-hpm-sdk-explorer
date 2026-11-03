'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {parseJsonc,patchLaunch}=require('../src/launch-file');
const {managed}=require('../src/debug-probes');
const config={name:'hpm_ft2232_debug',type:'cortex-debug',request:'launch',presentation:{group:'HPM SDK Explorer'}};

test('appending a plugin launch preserves user entries, comments, inputs and compounds byte for byte',()=>{
  const user='    { "name": "hpm_ft2232_debug", /* do not touch */ "type": "cppdbg", "program": "C:\\\\user\\\\app.exe", },';
  const tail='  ],\r\n  "inputs": [{"id":"user-input"}], // original input\r\n  "compounds": [{"name":"user","configurations":["hpm_ft2232_debug"]}]\r\n}\r\n';
  const text='// preamble\r\n{\r\n  "configurations": [\r\n'+user+'\r\n'+tail;
  const result=patchLaunch(text,config,managed);
  assert.ok(result.startsWith('// preamble\r\n'));
  assert.ok(result.includes(user));assert.ok(result.endsWith(tail));
  const parsed=parseJsonc(result).value;
  assert.equal(parsed.configurations.length,2);
  assert.equal(parsed.configurations[0].type,'cppdbg');
  assert.deepEqual(parsed.configurations[1],config);
});

test('updating an owned launch changes only that object range and is idempotent',()=>{
  const text='{\n  "configurations": [\n    {"name":"user",/* mine */"request":"attach"},\n    '+JSON.stringify(config)+' // owned note\n  ],\n  "custom": "unchanged"\n}\n';
  const array=parseJsonc(text).children.find(property=>property.key==='configurations').node;
  const old=array.children[1];const next={...config,name:'hpm_jlink_debug'};
  const result=patchLaunch(text,next,managed);
  assert.ok(result.startsWith(text.slice(0,old.start)));assert.ok(result.endsWith(text.slice(old.end)));
  assert.equal(patchLaunch(result,next,managed),result);
});

test('empty and configurations-free JSONC documents receive only the required new property',()=>{
  for(const text of ['', '{}', '{"version":"0.2.0",}', '{"inputs":[1,2,3]}', '{"configurations":[]}', '{"configurations":[{"name":"user"}]}']) {
    const result=parseJsonc(patchLaunch(text,config,managed)).value;
    assert.deepEqual(result.configurations.at(-1),config);
  }
});

test('invalid or ambiguous JSONC is rejected instead of rewriting user content',()=>{
  for(const text of ['{"configurations":{}}','{"configurations":[],"configurations":[]}', '{"configurations":[1,,2]}', '{/* unclosed']) assert.throws(()=>patchLaunch(text,config,managed));
});


test('repeated owned updates do not grow indentation in otherwise compact user files',()=>{
  let text='{"configurations":[{"name":"user","type":"cppdbg"}]}';
  for(let n=0;n<6;n++)text=patchLaunch(text,{...config,device:'HPM'+n},managed);
  assert.ok(text.includes('        "device": "HPM5"'));
  assert.ok(!text.includes('              "device"'));
});
