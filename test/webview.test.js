'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { renderHtml } = require('../src/webview');

test('webview uses a nonce and local resources without allowing inline script or workspace file access', () => {
  const html = renderHtml({ cssUri: 'vscode-webview://test/main.css?a=1&b=2', scriptUri: 'vscode-webview://test/main.js', cspSource: 'vscode-webview://test', nonce: 'test-nonce' });
  assert.match(html, /default-src 'none'/);
  assert.match(html, /script-src 'nonce-test-nonce'/);
  assert.match(html, /nonce="test-nonce" src="vscode-webview:\/\/test\/main.js"/);
  assert.match(html, /main.css\?a=1&amp;b=2/);
  assert.doesNotMatch(html, /\{\{\w+\}\}|unsafe-inline|https:\/\//);
});

test('all public commands have activation and manifest contributions', () => {
  const root = path.resolve(__dirname, '..');
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  const commands = new Set(pkg.contributes.commands.map(command => command.command));
  assert.equal(commands.size, pkg.contributes.commands.length);
  for (const command of ['open', 'apply', 'configure', 'build', 'selectSample', 'restoreSettings']) assert.ok(commands.has(`hpmExplorer.${command}`));
  assert.ok(pkg.contributes.views.hpmExplorer.some(view => view.id === 'hpmExplorer.sidebar'));
  assert.ok(pkg.activationEvents.includes('onStartupFinished'), 'status bar activates without opening the sidebar');
  assert.equal(pkg.contributes.viewsContainers.activitybar.find(view => view.id === 'hpmExplorer').title, 'HPM SDK Explorer');
  assert.equal(pkg.capabilities.untrustedWorkspaces.supported, false);
});
