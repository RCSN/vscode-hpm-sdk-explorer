'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { resolveLanguage, translate, messages } = require('../media/i18n');
const { t, configureLanguage, localizeResult } = require('../src/i18n');
const { renderHtml } = require('../src/webview');
const { statusLabels, createStatusBar } = require('../src/status-bar');
const { validateEnvironment } = require('../src/environment');

const han = /[\u3400-\u9fff]/;
const state = { workspace: { name: 'SDK' }, samples: [{ id: 'one', name: 'master', displayName: 'SPI/DMA/master', statusLabel: 'SPI/DMA/master', relativePath: 'samples/drivers/spi/dma/master' }], selection: { sampleId: 'one', board: 'hpm5100evk', memory: 'flash_xip', buildType: 'Debug' } };

test('automatic language follows VS Code, manual choices override it, other locales use English', () => {
  for (const locale of ['zh-cn', 'zh-CN', 'zh-tw', 'zh']) assert.equal(resolveLanguage('auto', locale), 'zh-cn');
  for (const locale of ['en', 'en-US', 'de', 'ja', '']) assert.equal(resolveLanguage('auto', locale), 'en');
  assert.equal(resolveLanguage('en', 'zh-cn'), 'en');
  assert.equal(resolveLanguage('zh-cn', 'en'), 'zh-cn');
});

test('translation preserves opaque parameters, paths and placeholders', () => {
  const value = 'D:/SDK/$&/${workspaceFolder}/hpm5100evk';
  assert.equal(translate('选择 {0} 程序', 'en', value), `Select the ${value} executable`);
  assert.equal(translate('选择 {0} 程序', 'zh-cn', value), `选择 ${value} 程序`);
  assert.equal(translate('samples/drivers/spi/master', 'en'), 'samples/drivers/spi/master');
  for (const [source, english] of Object.entries(messages)) {
    assert.doesNotMatch(english, han, source);
    const parameters = text => [...text.matchAll(/\{\d+\}/g)].map(match => match[0]).sort();
    assert.deepEqual(parameters(english), parameters(source), source);
  }
});

test('all three pages localize static labels, attributes and accessible names without relaxing CSP', () => {
  for (const template of ['index.html', 'environment.html', 'debug.html']) {
    for (const language of ['en', 'zh-cn']) {
      const html = renderHtml({ template, language, cssUri: './app.css', scriptUri: './app.js', cspSource: 'file:', nonce: 'locale-test' });
      assert.match(html, /script-src 'nonce-locale-test'/);
      assert.match(html, /nonce="locale-test" src=".\/messages.js"/);
      assert.match(html, /nonce="locale-test" src=".\/i18n.js"/);
      assert.doesNotMatch(html, /unsafe-inline|\{\{[A-Z_]+\}\}/);
      if (template !== 'index.html') assert.doesNotMatch(html, /id="language"|data-command="selectLanguage"/);
      if (language === 'en') {
        assert.match(html, /lang="en"/);
        assert.doesNotMatch(html.replace(/EN\s*\/\s*(?:中文|中)/g, ''), han);
      } else assert.match(html, /lang="zh-CN"/);
    }
  }
});

test('all status controls and tooltips switch language without changing example or board data', () => {
  const items = [];
  const vscode = { StatusBarAlignment: { Left: 1 }, window: { createStatusBarItem() { const item = { show() {}, hide() {} }; items.push(item); return item; } } };
  const status = createStatusBar(vscode, { subscriptions: [] });
  try {
    configureLanguage('en'); status.update(state);
    const english = statusLabels(state);
    for (const item of [...Object.values(english), ...items]) assert.doesNotMatch(item.text + item.tooltip + (item.name || ''), han);
    assert.equal(english.sample.text, '$(file-code) SPI/DMA/master');
    assert.equal(english.board.text, '$(circuit-board) hpm5100evk');
    assert.equal(english.debugConfiguration.text, '$(settings-gear) Debug Configuration');
    assert.equal(english.environment.text, '$(tools) HPM_SDK Environment');
    assert.equal(english.compiler.text, '$(code) Compiler: GCC');
    assert.match(english.compiler.tooltip, /Current compiler: GCC \(gcc\).*Click to switch/);
    configureLanguage('zh-cn'); status.update(state);
    assert.equal(statusLabels(state).debugConfiguration.text, '$(settings-gear) 调试配置');
    assert.equal(statusLabels(state).compiler.text, '$(code) 编译器：GCC');
    assert.match(statusLabels(state).compiler.tooltip, /当前编译器：GCC（gcc），点击切换/);
    assert.equal(items[0].name, 'HPM SDK：选择示例');
    assert.equal(statusLabels(state).sample.text, english.sample.text);
  } finally { configureLanguage('zh-cn'); }
});

test('cached validation notices switch language and retain field values', async () => {
  try {
    configureLanguage('zh-cn');
    const result = await validateEnvironment({});
    configureLanguage('en');
    const english = localizeResult(result);
    for (const value of Object.values(english.errors)) assert.doesNotMatch(value, han);
    assert.deepEqual(english.values, result.values);
    const notice = t('已保存到 {0}/.vscode/settings.json', 'D:/SDK');
    configureLanguage('zh-cn');
    assert.equal(t(notice), '已保存到 D:/SDK/.vscode/settings.json');
  } finally { configureLanguage('zh-cn'); }
});

test('native commands and settings have complete English and Chinese manifest resources', () => {
  const root = path.join(__dirname, '..');
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  const english = JSON.parse(fs.readFileSync(path.join(root, 'package.nls.json'), 'utf8'));
  const chinese = JSON.parse(fs.readFileSync(path.join(root, 'package.nls.zh-cn.json'), 'utf8'));
  for (const match of JSON.stringify(pkg).matchAll(/%([^%]+)%/g)) {
    assert.ok(english[match[1]], match[1]); assert.ok(chinese[match[1]], match[1]);
    assert.doesNotMatch(english[match[1]], han, match[1]);
  }
  assert.equal(pkg.contributes.configuration.properties['hpmExplorer.language'].default, 'auto');
  assert.ok(pkg.contributes.commands.some(item => item.command === 'hpmExplorer.selectLanguage'));
});


test('the sidebar owns the global language entry; the expanded panel has none', () => {
  const options = { cssUri: './main.css', scriptUri: './main.js', cspSource: 'file:', language: 'en' };
  assert.match(renderHtml(options), /data-command="selectLanguage"/);
  assert.doesNotMatch(renderHtml({ ...options, showLanguage: false }), /data-command="selectLanguage"/);
});
