'use strict';
const vscode = require('vscode');
const extensionManifest = require('../../package.json');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
async function run() {
  const folder = vscode.workspace.workspaceFolders[0];
  assert.equal(path.basename(folder.uri.fsPath), '.debug-workspace');
  const checks = [];
  const record = name => checks.push(name);
  const report = path.join(folder.uri.fsPath, 'test-report.json');
  try {
    const extension = vscode.extensions.getExtension(`${extensionManifest.publisher}.${extensionManifest.name}`);
    const api = await extension.activate();
    await api.ready;
    await api.execute('selectDebugProbe',{id:'jlink'});
    let model = await api.execute('debugModel');
    assert.ok(model.probes.some(probe=>probe.id==='custom:Original'));
    assert.equal(model.values.device, 'HPM5151xPEx');
    assert.equal(model.choices.defaults.hpm5100evk.device, 'HPM5151xPEx');
    record('real extension loads profiles and SDK board defaults');
    const original = await fs.readFile(path.join(folder.uri.fsPath, '.vscode/launch.json'), 'utf8');
    const previousBackups = new Set(await fs.readdir(path.join(folder.uri.fsPath, '.vscode')));
    model = await api.execute('saveDebug', { ...model, createCustom: true, values: { ...model.values, name: 'Visual debug', device: 'HPM5151xPEx' } });
    const launch = vscode.workspace.getConfiguration('launch', folder.uri);
    const profiles = launch.get('configurations');
    const generated=profiles.find(config=>config.presentation?.group==='HPM SDK Explorer');
    assert.equal(generated.name, 'hpm_visual_debug');
    assert.equal(generated.device, 'HPM5151xPEx');
    assert.equal(generated.preLaunchTask, 'Preserve build task');
    assert.deepEqual(profiles.find(profile=>profile.name==='Other'), { name: 'Other', type: 'cppdbg', request: 'launch' });
    assert.equal(profiles.find(profile=>profile.name==='Original').device,'HPM6880xBDx');
    assert.deepEqual(launch.get('inputs'), [{ id: 'keep-input', type: 'promptString', description: 'Keep me' }]);
    assert.deepEqual(launch.get('compounds'), [{ name: 'Keep compound', configurations: ['Other'] }]);
    assert.equal(api.getState().debug.name, 'hpm_visual_debug');
    assert.equal(api.getState().debug.label, 'Visual debug');
    record('VS Code launch update retains other profiles, custom fields, inputs and compounds');
    const backups = (await fs.readdir(path.join(folder.uri.fsPath, '.vscode'))).filter(name => name.startsWith('hpm-explorer.launch-backup.') && !previousBackups.has(name));
    assert.equal(backups.length, 1);
    assert.equal(await fs.readFile(path.join(folder.uri.fsPath, '.vscode', backups[0]), 'utf8'), original);
    record('exact original JSONC is backed up before save');
    const stale = model;
    model = await api.execute('saveDebug', { ...model, values: { ...model.values, speed: '4000' } });
    assert.deepEqual(vscode.workspace.getConfiguration('launch', folder.uri).get('configurations').find(config=>config.presentation?.group==='HPM SDK Explorer').serverArgs, ['-speed', '4000']);
    await assert.rejects(api.execute('saveDebug', stale), /已改变/);
    record('J-Link speed uses server arguments and stale edits are rejected');
    await vscode.commands.executeCommand('hpmExplorer.debugConfiguration');
    record('visual debug webview opens through the status-bar command');
    const document = await vscode.workspace.openTextDocument(path.join(folder.uri.fsPath, '.vscode/launch.json'));
    const edit = new vscode.WorkspaceEdit();
    edit.insert(document.uri, new vscode.Position(0, 0), '// unsaved edit\n');
    await vscode.workspace.applyEdit(edit);
    await assert.rejects(api.execute('debugModel'), /未保存/);
    await document.save();
    record('unsaved launch editor prevents accidental overwrites');
    if (vscode.workspace.workspaceFile) {
      const other = vscode.workspace.workspaceFolders[1];
      assert.deepEqual(vscode.workspace.getConfiguration('launch', other.uri).get('configurations'), [{ name: 'Untouched', type: 'cppdbg', request: 'launch' }]);
      record('multi-root saves stay within the chosen SDK folder');
    }
    await fs.writeFile(report, JSON.stringify({ passed: true, checks }, null, 2));
  } catch (error) { await fs.writeFile(report, JSON.stringify({ passed: false, checks, error: error.stack }, null, 2)); throw error; }
}
module.exports = { run };
