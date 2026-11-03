'use strict';

const { t } = require('./i18n');

// A JSONC range reader: edits below replace only an owned configuration's value
// or insert a new value. User entries, comments and other properties stay intact.
function parseJsonc(text) {
  let cursor = 0;
  function fail() { throw new Error(t("launch.json 格式无效（位置 {0}），未修改文件。", cursor)); }
  function skip() {
    for (;;) {
      while (/\s/.test(text[cursor] || '') || text[cursor] === '\uFEFF') cursor++;
      if (text.slice(cursor,cursor+2) === '//') { while(cursor<text.length && text[cursor]!=='\n') cursor++; }
      else if (text.slice(cursor,cursor+2) === '/*') { const end=text.indexOf('*/',cursor+2); if(end<0)fail();cursor=end+2; }
      else return;
    }
  }
  function string() {
    const start=cursor++;
    while(cursor<text.length) {
      const char=text[cursor++];
      if(char==='\\') cursor++;
      else if(char==='"') { try { return JSON.parse(text.slice(start,cursor)); } catch { fail(); } }
    }
    fail();
  }
  function value() {
    skip();const start=cursor;const char=text[cursor];
    if(char==='{' || char==='[') {
      cursor++;const object=char==='{';const close=object?'}':']';const children=[];const result=object?{}:[];
      skip();
      while(text[cursor]!==close) {
        if(cursor>=text.length)fail();
        let key;let keyStart;
        if(object) { if(text[cursor]!=='"')fail();keyStart=cursor;key=string();skip();if(text[cursor++]!==':')fail(); }
        const node=value();
        if(object) { if(Object.prototype.hasOwnProperty.call(result,key))fail();Object.defineProperty(result,key,{value:node.value,enumerable:true,writable:true,configurable:true}); }
        else result.push(node.value);
        children.push(object?{key,keyStart,node}:node);
        skip();
        if(text[cursor]===',') { node.comma=cursor++;skip(); }
        else if(text[cursor]!==close)fail();
      }
      const closing=cursor++;
      return {start,end:cursor,closing,type:object?'object':'array',children,value:result};
    }
    if(char==='"')return {start,value:string(),end:cursor,type:'string'};
    const token=text.slice(cursor).match(/^(?:true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)/)?.[0];
    if(!token)fail();cursor+=token.length;
    return {start,end:cursor,value:JSON.parse(token),type:'literal'};
  }
  const root=value();skip();if(cursor!==text.length)fail();return root;
}
function indentation(text,offset) { const line=text.slice(text.lastIndexOf('\n',offset-1)+1,offset);return /^\s*$/.test(line)?line.replace(/\r/g,''):''; }
function indentUnit(text) {
  if (/\n\t/.test(text)) return '\t';
  const widths=[...text.matchAll(/(?:^|\n)( +)\S/g)].map(match=>match[1].length);
  const width=widths.length?Math.min(...widths):4;
  return ' '.repeat(width>8?4:width);
}
function insertMember(text,container,content) {
  const eol=text.includes('\r\n')?'\r\n':'\n';
  const closingIndent=indentation(text,container.closing);
  const unit=indentUnit(text);
  const first=container.children[0];
  const firstStart=container.type==='array'?first?.start:first?.keyStart;
  const indent=firstStart===undefined?closingIndent+unit:indentation(text,firstStart)||closingIndent+unit;
  const last=container.children.at(-1);
  const lastNode=container.type==='array'?last:last?.node;
  const trailing=lastNode?.comma!==undefined;
  const lineStart=text.lastIndexOf('\n',container.closing-1)+1;
  const insertion=/^[ \t\r]*$/.test(text.slice(lineStart,container.closing))?lineStart:container.closing;
  const body=content.replace(/\n/g,eol+indent);
  const prefix=insertion>0 && text[insertion-1]!=='\n'?eol:'';
  const addition=prefix+indent+body+(trailing?',':'')+eol+(insertion===container.closing?closingIndent:'');
  const edits=[{start:insertion,end:insertion,text:addition}];
  if(lastNode && !trailing)edits.push({start:lastNode.end,end:lastNode.end,text:','});
  return edits.sort((a,b)=>b.start-a.start).reduce((source,edit)=>source.slice(0,edit.start)+edit.text+source.slice(edit.end),text);
}
function patchLaunch(text,config,match) {
  if(!text.trim())return JSON.stringify({version:'0.2.0',configurations:[config]},null,4)+'\n';
  const root=parseJsonc(text);
  if(root.type!=='object')throw new Error(t("launch.json 顶层必须是对象，未修改文件。"));
  const property=root.children.find(item=>item.key==='configurations');
  if(!property) {
    const content='"configurations": '+JSON.stringify([config],null,4);
    return insertMember(text,root,content);
  }
  const array=property.node;
  if(array.type!=='array')throw new Error(t("launch.json 的 configurations 必须是数组，未修改文件。"));
  const found=array.children.filter(node=>match(node.value));
  if(found.length>1)throw new Error(t("发现重复的插件调试条目，请先检查 launch.json。"));
  const unit=indentUnit(text);
  if(!found.length)return insertMember(text,array,JSON.stringify(config,null,unit));
  const node=found[0];
  if(JSON.stringify(node.value)===JSON.stringify(config))return text;
  const indent=indentation(text,node.start);
  const eol=text.includes('\r\n')?'\r\n':'\n';
  const replacement=JSON.stringify(config,null,unit).replace(/\n/g,eol+indent);
  return text.slice(0,node.start)+replacement+text.slice(node.end);
}
module.exports={parseJsonc,patchLaunch};
