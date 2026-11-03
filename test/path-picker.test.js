'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { pickPath } = require('../src/path-picker');

function fakeVscode(result) {
  const calls = [];
  return {
    calls,
    Uri: { file: fsPath => ({ scheme: 'file', fsPath }) },
    window: { async showOpenDialog(options) { calls.push(options); return result; } }
  };
}

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'hpm-native-picker-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const executable = path.join(root, process.platform === 'win32' ? 'cmake.exe' : 'cmake');
  await fs.writeFile(executable, 'fixture');
  return { root, executable };
}

test('SDK browsing uses the system folder dialog and returns the selected folder', async t => {
  const { root } = await fixture(t);
  const vscode = fakeVscode([{ fsPath: root }]);
  assert.equal(await pickPath(vscode, { title: 'SDK', value: root, directoriesOnly: true }), root);
  const [options] = vscode.calls;
  assert.equal(options.title, 'SDK');
  assert.equal(options.defaultUri.fsPath, root);
  assert.equal(options.canSelectFolders, true);
  assert.equal(options.canSelectFiles, false);
  assert.equal(options.canSelectMany, false);
  assert.equal(options.filters, undefined);
});

test('program browsing uses the system file dialog with the current executable selected', async t => {
  const { root, executable } = await fixture(t);
  const vscode = fakeVscode([{ fsPath: executable }]);
  assert.equal(await pickPath(vscode, { title: 'CMAKE', value: `"${executable}"`, workspaceRoot: root }), executable);
  const [options] = vscode.calls;
  assert.equal(options.defaultUri.fsPath, executable);
  assert.equal(options.canSelectFiles, true);
  assert.equal(options.canSelectFolders, false);
  assert.equal(options.canSelectMany, false);
  assert.deepEqual(options.filters, process.platform === 'win32' ? { '可执行文件': ['exe'], '所有文件': ['*'] } : undefined);
});

test('folder mode opens the parent when the current value is a file', async t => {
  const { root, executable } = await fixture(t);
  const vscode = fakeVscode(undefined);
  await pickPath(vscode, { title: 'Toolchain', value: executable, directoriesOnly: true });
  assert.equal(vscode.calls[0].defaultUri.fsPath, root);
});

test('bare commands and missing paths fall back to the workspace', async t => {
  const { root } = await fixture(t);
  for (const value of ['cmake', '', path.join(root, 'missing', 'cmake.exe')]) {
    const vscode = fakeVscode(undefined);
    await pickPath(vscode, { title: 'CMAKE', value, workspaceRoot: root });
    assert.equal(vscode.calls[0].defaultUri.fsPath, root);
  }
});

test('workspace variables and relative paths resolve before opening the dialog', async t => {
  const { root } = await fixture(t);
  const child = path.join(root, '工具链 with spaces');
  await fs.mkdir(child);
  for (const value of ['${workspaceFolder}/工具链 with spaces', './工具链 with spaces']) {
    const vscode = fakeVscode(undefined);
    await pickPath(vscode, { title: 'Toolchain', value, workspaceRoot: root, directoriesOnly: true });
    assert.equal(vscode.calls[0].defaultUri.fsPath, child);
  }
});

test('cancelling the system dialog returns no selection', async t => {
  const { root } = await fixture(t);
  for (const result of [undefined, []]) {
    const vscode = fakeVscode(result);
    assert.equal(await pickPath(vscode, { title: 'Cancel', workspaceRoot: root }), undefined);
    assert.equal(vscode.calls.length, 1);
  }
});

test('dialog errors propagate to the environment view', async t => {
  const { root } = await fixture(t);
  const vscode = fakeVscode();
  vscode.window.showOpenDialog = async () => { throw new Error('Dialog failed'); };
  await assert.rejects(pickPath(vscode, { title: 'SDK', workspaceRoot: root }), /Dialog failed/);
});
