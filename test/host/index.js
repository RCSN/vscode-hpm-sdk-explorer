'use strict';

const vscode = require('vscode');
const extensionManifest = require('../../package.json');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');

async function run() {
  const folder = vscode.workspace.workspaceFolders?.[0];
  assert.ok(folder?.uri.fsPath.endsWith('.test-workspace'), 'Only run host tests against the isolated .test-workspace fixture');
  const reportFile = path.join(folder.uri.fsPath, 'test-report.json');
  const checks = [];
  const record = name => { checks.push(name); console.log(`PASS: ${name}`); };
  async function assertBuildTypeCoherent(label) {
    const state = apiForCodeModel.getState();
    assert.equal(state.selection.buildType, label);
    const cmake = vscode.workspace.getConfiguration('cmake', folder.uri);
    const expected = label.toLowerCase();
    const variants = cmake.get('defaultVariants').buildType;
    const activeVariant = Object.values(variants.choices).find(choice => choice.short === label);
    assert.equal(activeVariant.buildType, expected);
    const cmakeExtension = await vscode.extensions.getExtension('ms-vscode.cmake-tools').activate();
    const sample = state.samples.find(item => item.id === state.selection.sampleId);
    const project = await cmakeExtension.getApi(2).getProject(vscode.Uri.file(sample.directory));
    assert.equal(await project.getActiveBuildType(), expected, 'the actual CMake Tools active build type must match the SDK');
    assert.equal(cmake.get('configureSettings').CMAKE_BUILD_TYPE, expected);
    const replies = path.join(state.buildDirectory, '.cmake', 'api', 'v1', 'reply');
    const modelFile = (await fs.readdir(replies)).find(name => /^codemodel-v2-.*\.json$/.test(name));
    assert.ok(modelFile, 'CMake File API code model is generated');
    const model = JSON.parse(await fs.readFile(path.join(replies, modelFile), 'utf8'));
    assert.ok(model.configurations.some(config => config.name === activeVariant.buildType), 'active variant must match a generated configuration exactly, including case');
  }
  async function assertEnvironmentInherited(buildDirectory, sdkRoot) {
    const cmake = vscode.workspace.getConfiguration('cmake', folder.uri);
    const normalize = value => process.platform === 'win32' ? path.resolve(value).toLowerCase() : path.resolve(value);
    const common = cmake.get('environment', {});
    const configure = cmake.get('configureEnvironment', {});
    for (const key of ['HPM_SDK_BASE', 'GNURISCV_TOOLCHAIN_PATH', 'HPM_SDK_TOOLCHAIN_VARIANT', 'CMAKE', 'NINJA', 'PYTHON3', 'OPENOCD', 'OPENOCD_SCRIPTS']) {
      assert.equal(Object.hasOwn(configure, key), false, `${key} must have one common definition`);
    }
    for (const stage of ['configure', 'build']) {
      const lines = (await fs.readFile(path.join(buildDirectory, `${stage}-environment.txt`), 'utf8')).split(/\r?\n/);
      assert.equal(normalize(lines[0]), normalize(sdkRoot), `${stage} inherits the selected SDK`);
      assert.equal(normalize(lines[1]), normalize(common.GNURISCV_TOOLCHAIN_PATH), `${stage} inherits the selected toolchain`);
      if (common.EXPLORER_COMMON) {
        assert.equal(lines[2], 'common-kept');
        assert.equal(lines[3], (stage === 'configure' ? configure.EXPLORER_CONFIGURE : common.EXPLORER_CONFIGURE) || '');
      }
    }
  }
  let apiForCodeModel;

  try {
    const extension = vscode.extensions.getExtension(`${extensionManifest.publisher}.${extensionManifest.name}`);
    assert.ok(extension, 'Development extension discovered');
    const activationDeadline = Date.now() + 20000;
    while (!extension.isActive && Date.now() < activationDeadline) await new Promise(resolve => setTimeout(resolve, 100));
    assert.equal(extension.isActive, true, 'startup must activate the extension without a sidebar click or explicit activate call');
    const api = extension.exports;
    apiForCodeModel = api;
    await api.ready;
    assert.ok(api.getState().workspace, 'startup discovers the SDK for status bar restoration');
    assert.equal(extension.packageJSON.contributes.viewsContainers.activitybar.find(view => view.id === 'hpmExplorer').title, 'HPM SDK Explorer');
    record('startup activates and restores SDK status without opening the sidebar');
    const languageSettings = path.join(folder.uri.fsPath, '.vscode/settings.json');
    const languageLaunch = path.join(folder.uri.fsPath, '.vscode/launch.json');
    const settingsBeforeLanguage = await fs.readFile(languageSettings, 'utf8');
    const launchBeforeLanguage = await fs.readFile(languageLaunch, 'utf8');
    const selectionBeforeLanguage = { ...api.getState().selection };
    const waitLanguage = async value => {
      for (let attempt = 0; attempt < 100 && api.getState().language !== value; attempt++) await new Promise(resolve => setTimeout(resolve, 30));
      assert.equal(api.getState().language, value);
    };
    assert.equal(api.getState().language, /^zh/i.test(vscode.env.language) ? 'zh-cn' : 'en');
    if (process.env.HPM_EXPLORER_TEST_MISSING_LANGUAGE_REGISTRATION === '1') assert.equal(vscode.workspace.getConfiguration('hpmExplorer').inspect('language')?.defaultValue, undefined);
    await vscode.commands.executeCommand('hpmExplorer.selectLanguage', 'en');
    await waitLanguage('en');
    const statusText = key => api.getStatus().find(item => item.key === key).text;
    assert.equal(statusText('debugConfiguration'), '$(settings-gear) Debug Configuration');
    assert.equal(statusText('environment'), '$(tools) HPM_SDK Environment');
    assert.match(statusText('compiler'), /^\$\(code\) Compiler: (GCC|ZCC|Andes GCC|Andes LLVM)$/);
    await api.execute('environment');
    await api.execute('debugConfiguration');
    await api.execute('selectLanguage', { value: 'zh-cn' });
    await waitLanguage('zh-cn');
    assert.equal(statusText('debugConfiguration'), '$(settings-gear) 调试配置');
    assert.match(statusText('compiler'), /^\$\(code\) 编译器：/);
    assert.equal(await fs.readFile(languageSettings, 'utf8'), settingsBeforeLanguage);
    assert.equal(await fs.readFile(languageLaunch, 'utf8'), launchBeforeLanguage);
    assert.deepEqual(api.getState().selection, selectionBeforeLanguage);
    record('automatic language and manual English/Chinese switching update status and pages without changing workspace configuration');
    if (process.env.HPM_EXPLORER_TEST_MISSING_LANGUAGE_REGISTRATION === '1') {
      assert.equal(vscode.workspace.getConfiguration('hpmExplorer').inspect('language')?.defaultValue, undefined);
      assert.equal(vscode.workspace.getConfiguration('hpmExplorer').inspect('language')?.globalValue, undefined);
      await api.execute('selectLanguage', { value: 'auto' });
      await waitLanguage(/^zh/i.test(vscode.env.language) ? 'zh-cn' : 'en');
      record('fresh-user automatic language and manual switching work without registering or writing hpmExplorer.language');
      await fs.writeFile(reportFile, JSON.stringify({ passed: true, checks }, null, 2));
      return;
    }


    if (process.env.HPM_EXPLORER_TEST_MISSING_REGISTRATION === '1') {
      assert.equal(vscode.workspace.getConfiguration('hpmExplorer', folder.uri).inspect('sdkPath')?.defaultValue, undefined);
      const settingsFile = path.join(folder.uri.fsPath, '.vscode', 'settings.json');
      const original = await fs.readFile(settingsFile, 'utf8');
      const response = await api.execute('saveEnvironment', { values: {} });
      assert.equal(response.valid, false);
      assert.equal(response.reloadRequired, true);
      assert.match(response.errors._global, /重新加载窗口/);
      assert.equal(await fs.readFile(settingsFile, 'utf8'), original);
      record('missing registration requests reload before any CMake settings write');
      await fs.writeFile(reportFile, JSON.stringify({ passed: true, checks }, null, 2));
      return;
    }
    assert.equal(api.getState().environment.status, 'ready', JSON.stringify(api.getState().environment.errors));
    const startupEnvironment = api.getState().environment;
    const underPackage = value => value.replace(/\\/g, '/').toLowerCase().startsWith(startupEnvironment.packageRoot.replace(/\\/g, '/').toLowerCase() + '/');
    assert.ok(startupEnvironment.packageRoot, 'a coherent SDK environment package was selected');
    for (const key of ['GNURISCV_TOOLCHAIN_PATH','CMAKE','NINJA','PYTHON3','OPENOCD']) {
      assert.equal(startupEnvironment.sources[key], 'package', `${key} is automatically sourced from sdk_env`);
      assert.ok(underPackage(startupEnvironment.values[key]), `${key} is under the same package root`);
    }
    record('unmarked legacy tool paths are replaced by one coherent sdk_env package');

    if (process.env.HPM_EXPLORER_TEST_BOOTSTRAP === '1') {
      const saved = JSON.parse(await fs.readFile(path.join(folder.uri.fsPath, '.vscode/settings.json'), 'utf8'));
      for (const key of ['HPM_SDK_BASE','GNURISCV_TOOLCHAIN_PATH','CMAKE','NINJA','PYTHON3','OPENOCD','HPM_SDK_TOOLCHAIN_VARIANT']) assert.ok(saved['cmake.environment'][key], `${key} is automatically persisted`);
      assert.equal(path.resolve(saved['hpmExplorer.sdkPath']), path.resolve(folder.uri.fsPath));
      assert.equal(await fs.readFile(path.join(folder.uri.fsPath, 'build/bootstrap-sentinel.txt'), 'utf8'), 'automatic environment setup must not build or delete outputs');
      const original = JSON.parse(await fs.readFile(path.join(folder.uri.fsPath, '.vscode/hpm-explorer.settings-backup.json'), 'utf8'));
      assert.equal(original.values.sourceDirectory.exists, false);
      record('a fresh SDK workspace discovers sdk_env and automatically saves every environment field without building');
      await fs.writeFile(reportFile, JSON.stringify({ passed: true, checks }, null, 2));
      return;
    }
    record('startup validates all environment fields and automatically persists discovered tools');
    for (const key of ['sdkPath', 'pythonPath', 'openocdPath']) assert.equal(vscode.workspace.getConfiguration('hpmExplorer', folder.uri).inspect(key)?.defaultValue, '', `registered setting: ${key}`);
    record('all SDK environment settings are registered with VS Code');
    let state = api.getState();
    assert.equal(state.samples.length, 5);
    assert.equal(state.boards.length, 3);
    record('activation and SDK catalog');
    const incompatible = state.samples.find(item => item.relativePath === 'samples/unsupported');
    assert.equal(incompatible.compatibility.status, 'unsupported');
    assert.equal(state.compatibilitySummary.unsupported, 1);
    await api.execute('chooseBoard', { value: 'hpm6800evk' });
    assert.equal(api.getState().samples.find(item => item.id === incompatible.id).compatibility.status, 'supported');
    await api.execute('chooseSample', { id: incompatible.id });
    await api.execute('chooseBoard', { value: 'hpm5100evk' });
    const sentinel = path.join(folder.uri.fsPath, 'build', 'compatibility-sentinel.txt');
    await fs.mkdir(path.dirname(sentinel), { recursive: true });
    await fs.writeFile(sentinel, 'keep incompatible builds from deleting this');
    const settingsBeforeRejectedBuild = await fs.readFile(path.join(folder.uri.fsPath, '.vscode', 'settings.json'), 'utf8');
    await assert.rejects(api.execute('build'), /不支持此示例/);
    assert.equal(await fs.readFile(sentinel, 'utf8'), 'keep incompatible builds from deleting this');
    assert.equal(await fs.readFile(path.join(folder.uri.fsPath, '.vscode', 'settings.json'), 'utf8'), settingsBeforeRejectedBuild);
    record('board changes update compatibility and rejected builds preserve settings and output');
    let cmake = vscode.workspace.getConfiguration('cmake', folder.uri);
    const before = cmake.get('sourceDirectory');
    const sample = state.samples.find(item => item.relativePath === 'samples/demo');
    await api.execute('chooseSample', { id: sample.id });
    await api.execute('chooseMemory', { value: 'ram' });
    await api.execute('chooseBuildType', { value: 'Release' });
    assert.equal(cmake.get('sourceDirectory'), before);
    record('selection does not mutate CMake settings');
    await api.execute('apply');
    cmake = vscode.workspace.getConfiguration('cmake', folder.uri);
    assert.equal(cmake.get('sourceDirectory').replace(/\\/g, '/'), sample.directory.replace(/\\/g, '/'));
    assert.equal(cmake.get('configureSettings').HPM_BUILD_TYPE, 'ram');
    assert.equal(cmake.get('configureSettings').CMAKE_BUILD_TYPE, 'release');
    assert.equal(cmake.get('configureSettings').KEEP_ME, 'yes');
    assert.deepEqual(cmake.get('configureArgs'), ['-DFEATURE=ON']);
    assert.equal(cmake.get('useCMakePresets'), 'never');
    assert.ok(api.getState().applied);
    const backup = JSON.parse(await fs.readFile(path.join(folder.uri.fsPath, '.vscode', 'hpm-explorer.settings-backup.json'), 'utf8'));
    assert.equal(backup.values.sourceDirectory.value, '${workspaceFolder}/samples/hello_world');
    assert.ok(backup.settingsFileText.includes('cmake.sourceDirectory'));
    record('real VS Code settings application and backup');
    await vscode.commands.executeCommand('hpmExplorer.open');
    record('webview panel opens');
    await api.execute('build');
    state = api.getState();
    assert.equal(path.resolve(state.buildDirectory), path.join(folder.uri.fsPath, 'build'));
    const marker = JSON.parse(await fs.readFile(path.join(state.buildDirectory, 'output', 'built.json'), 'utf8'));
    assert.equal(marker.memory, 'ram');
    assert.equal(marker.type, 'release');
    assert.equal(marker.board, 'hpm5100evk');
    await assertBuildTypeCoherent('Release');
    record('Release cache and active variant exactly match the SDK File API code model');
    record('CMake Tools configure and build use selected parameters');
    assert.equal(cmake.get('configureEnvironment').EXPLORER_CONFIGURE, 'configure-only');
    await assertEnvironmentInherited(state.buildDirectory, folder.uri.fsPath);
    record('legacy duplicate bindings migrate and real configure/build inherit the common environment with stage-specific overrides preserved');
    const oldDirectory = state.buildDirectory;
    await fs.writeFile(path.join(oldDirectory, 'obsolete.txt'), 'must be removed when configuration changes');
    await api.execute('chooseMemory', { value: 'flash_xip' });
    await api.execute('chooseBuildType', { value: 'Debug' });
    await api.execute('build');
    state = api.getState();
    assert.equal(state.buildDirectory, oldDirectory);
    await assert.rejects(fs.stat(path.join(oldDirectory, 'obsolete.txt')), { code: 'ENOENT' });
    const next = JSON.parse(await fs.readFile(path.join(state.buildDirectory, 'output', 'built.json'), 'utf8'));
    assert.equal(next.memory, 'flash_xip');
    assert.equal(next.type, 'debug');
    await assertBuildTypeCoherent('Debug');
    record('Debug cache and active variant exactly match the SDK File API code model');
    record('mode and build type switches clean old output in the same SDK/build');
    await fs.writeFile(path.join(oldDirectory, 'incremental.txt'), 'must survive the same configuration');
    await api.execute('build');
    assert.equal(await fs.readFile(path.join(oldDirectory, 'incremental.txt'), 'utf8'), 'must survive the same configuration');
    record('same configuration preserves incremental build output');
    const otherSample = state.samples.find(item => item.relativePath === 'samples/hello_world');
    await api.execute('chooseSample', { id: otherSample.id });
    await api.execute('build');
    await assert.rejects(fs.stat(path.join(oldDirectory, 'incremental.txt')), { code: 'ENOENT' });
    const newCache = await fs.readFile(path.join(oldDirectory, 'CMakeCache.txt'), 'utf8');
    assert.ok(newCache.replace(/\\/g, '/').toLowerCase().includes(otherSample.directory.replace(/\\/g, '/').toLowerCase()));
    record('sample switches clean the shared cache and use the new source');
    await api.execute('chooseBoard', { value: 'hpm6800evk' });
    await api.execute('chooseSample', { id: sample.id });
    assert.equal(api.getState().selection.board, 'hpm6800evk');
    record('choosing a sample preserves the board selected from the status bar or panel');
    const oldSample = state.samples.find(item => item.relativePath === 'samples/cherryrb');
    const headset = state.samples.find(item => item.relativePath.endsWith('/audio_v2_headset'));
    await vscode.commands.executeCommand('hpmExplorer.selectSample', oldSample.id);
    assert.equal(api.getState().configured, true);
    if (vscode.workspace.workspaceFolders[1]) await vscode.commands.executeCommand('cmake.selectActiveFolder', [path.basename(vscode.workspace.workspaceFolders[1].uri.fsPath)]);
    // Exercise the exact status-bar command followed by the native CMake build button.
    await vscode.commands.executeCommand('hpmExplorer.selectSample', headset.id);
    assert.equal(api.getState().configured, true);
    let nativeResult = await vscode.commands.executeCommand('cmake.build');
    assert.equal(nativeResult, 0);
    let actual = JSON.parse(await fs.readFile(path.join(oldDirectory, 'output', 'built.json'), 'utf8'));
    assert.equal(actual.source.toLowerCase(), headset.directory.replace(/\\/g, '/').toLowerCase());
    record('status bar selection switches from cherryrb to audio_v2_headset before native CMake Build');
    await vscode.commands.executeCommand('hpmExplorer.selectBoard', 'hpm5100evk');
    await vscode.commands.executeCommand('hpmExplorer.selectMemory', 'ram');
    await vscode.commands.executeCommand('hpmExplorer.selectBuildType', 'Release');
    nativeResult = await vscode.commands.executeCommand('cmake.build');
    assert.equal(nativeResult, 0);
    actual = JSON.parse(await fs.readFile(path.join(oldDirectory, 'output', 'built.json'), 'utf8'));
    assert.equal(actual.source.toLowerCase(), headset.directory.replace(/\\/g, '/').toLowerCase());
    assert.equal(actual.board, 'hpm5100evk');
    assert.equal(actual.memory, 'ram');
    assert.equal(actual.type, 'release');
    record('status bar board, memory and build type selections synchronize native CMake Build');
    const cacheBeforeReselect = await fs.stat(path.join(oldDirectory, 'CMakeCache.txt'));
    const configurationEvents = [];
    const changeSubscription = vscode.workspace.onDidChangeConfiguration(event => { if(event.affectsConfiguration('cmake', folder.uri)) configurationEvents.push(event); });
    try {
      await vscode.commands.executeCommand('hpmExplorer.selectBoard', 'hpm5100evk');
      await new Promise(resolve => setTimeout(resolve, 100));
      assert.equal(configurationEvents.length, 0);
      assert.equal((await fs.stat(path.join(oldDirectory, 'CMakeCache.txt'))).mtimeMs, cacheBeforeReselect.mtimeMs);
      assert.equal(api.getState().configured, true);
    } finally { changeSubscription.dispose(); }
    record('reselecting the configured board neither rewrites settings nor runs CMake');


    // Debug interface changes must not launch a session, execute a task, or reconfigure CMake.
    const debugSessions = [];
    const debugSubscription = vscode.debug.onDidStartDebugSession(session => debugSessions.push(session));
    try {
      const cacheBeforeDebug = (await fs.stat(path.join(oldDirectory, 'CMakeCache.txt'))).mtimeMs;
      await api.execute('selectDebugProbe', { id: 'board-default' });
      await api.execute('chooseBoard', { value: 'hpm5300evk' });
      const owned = () => vscode.workspace.getConfiguration('launch', folder.uri).get('configurations').find(config => config.presentation?.group === 'HPM SDK Explorer');
      assert.equal(owned().name,'hpm_ft2232_debug');
      await api.execute('selectDebugProbe', { id: 'jlink' });
      assert.equal(owned().device, 'HPM5361xCBx');
      assert.equal(owned().name, 'hpm_jlink_debug');
      assert.ok(owned().svdFile.endsWith('/HPM5361_svd.xml'));
      assert.equal(vscode.workspace.getConfiguration('debug').get('showInStatusBar'), 'never');
      for (const id of ['dap', 'ft2232', 'nds_aice_micro']) {
        await api.execute('selectDebugProbe', { id });
        assert.equal(owned().name, `hpm_${id === 'dap' ? 'cmsis_dap' : id}_debug`);
        assert.ok(owned().configFiles[0].endsWith((id === 'dap' ? 'cmsis_dap' : id) + '.cfg'));
        assert.ok(owned().configFiles[1].endsWith('/soc/hpm5300.cfg'));
        assert.ok(owned().configFiles[2].endsWith('/boards/hpm5300evk.cfg'));
      }
      let debugModel = await api.execute('debugModel');
      await api.execute('saveDebug', { ...debugModel, createCustom: true, probeFile: '${workspaceFolder}/.vscode/custom-probe.cfg', values: { ...debugModel.values, name: 'My custom probe', servertype: 'openocd' } });
      await api.execute('chooseBoard', { value: 'hpm6800evk' });
      assert.equal(api.getState().debug.probeId, 'custom:My custom probe');
      assert.equal(owned().name,'hpm_my_custom_probe_debug');
      assert.equal(owned().configFiles[0], '${workspaceFolder}/.vscode/custom-probe.cfg');
      assert.ok(owned().configFiles[1].endsWith('/soc/hpm6880.cfg'));
      assert.ok(owned().configFiles[2].endsWith('/boards/hpm6800evk.cfg'));
      await api.execute('selectDebugProbe', { id: 'jlink' });
      assert.equal(owned().device, 'HPM6880xBDx');
      assert.equal(owned().configFiles, undefined);
      assert.equal((await fs.stat(path.join(oldDirectory, 'CMakeCache.txt'))).mtimeMs, cacheBeforeDebug);
      assert.equal(debugSessions.length, 0);
      const launchData = JSON.parse(await fs.readFile(path.join(folder.uri.fsPath,'.vscode/launch.json'),'utf8'));
      assert.equal(launchData.configurations.find(config=>config.name==='Old JLink').device,'HPM6880xBDx');
      assert.deepEqual(launchData.configurations.find(config=>config.name==='Other application'),{name:'Other application',type:'cppdbg',request:'launch',program:'other.exe'});
      assert.equal(launchData.inputs[0].id,'keep');
      assert.equal(launchData.configurations.filter(config=>config.presentation?.group==='HPM SDK Explorer').length,1);
      record('probe and custom interface changes follow board metadata without starting debug or CMake');
      await api.execute('chooseBoard', { value: 'hpm5100evk' });
    } finally { debugSubscription.dispose(); }

    await vscode.commands.executeCommand('hpmExplorer.environment');
    record('SDK environment editor opens');
    const settingsFile = path.join(folder.uri.fsPath, '.vscode', 'settings.json');
    const environmentValues = JSON.parse(await fs.readFile(path.join(folder.uri.fsPath, '.vscode', 'hpm-explorer-test-tools.json'),'utf8'));
    await fs.unlink(settingsFile);
    const rejected = await api.execute('saveEnvironment',{values:{...environmentValues,CMAKE:path.join(folder.uri.fsPath,'missing-cmake')}});
    assert.equal(rejected.valid,false);
    await assert.rejects(fs.stat(settingsFile),{code:'ENOENT'});
    record('invalid environment does not create settings.json');
    const savedEnvironment = await api.execute('saveEnvironment',{values:environmentValues});
    assert.equal(savedEnvironment.valid,true,JSON.stringify(savedEnvironment.errors));
    assert.equal(savedEnvironment.saved,true);
    cmake = vscode.workspace.getConfiguration('cmake',folder.uri);
    assert.equal(cmake.get('cmakePath'),environmentValues.CMAKE.replace(/\\/g,'/'));
    assert.equal(cmake.get('generator'),'Ninja');
    assert.equal(cmake.get('configureSettings').python_exec,environmentValues.PYTHON3.replace(/\\/g,'/'));
    assert.equal(cmake.get('configureSettings').CMAKE_MAKE_PROGRAM,environmentValues.NINJA.replace(/\\/g,'/'));
    assert.ok(await fs.stat(settingsFile));
    const completeSettings = await fs.readFile(settingsFile, 'utf8');
    const missingOpenOcd = await api.execute('saveEnvironment', { values: { ...environmentValues, OPENOCD: '' } });
    assert.equal(missingOpenOcd.valid, false);
    assert.ok(missingOpenOcd.errors.OPENOCD);
    assert.equal(await fs.readFile(settingsFile, 'utf8'), completeSettings, 'an incomplete environment never partially saves');
    assert.equal(api.getState().environment.status, 'missing');
    const detectedAgain = await api.execute('detectEnvironment', { values: environmentValues });
    assert.equal(detectedAgain.valid, true, JSON.stringify(detectedAgain.errors));
    assert.equal(api.getState().environment.status, 'ready');
    record('missing required OpenOCD is reported without settings writes and automatic detection restores readiness');
    if (process.env.HPM_EXPLORER_TEST_ZCC_PATH) {
      const zcc = await api.execute('saveEnvironment', { values: { ...environmentValues, GNURISCV_TOOLCHAIN_PATH: process.env.HPM_EXPLORER_TEST_ZCC_PATH, HPM_SDK_TOOLCHAIN_VARIANT: 'gcc' } });
      assert.equal(zcc.valid, true, JSON.stringify(zcc.errors));
      assert.equal(zcc.values.HPM_SDK_TOOLCHAIN_VARIANT, 'zcc');
      assert.match(zcc.versions.GNURISCV_TOOLCHAIN_PATH, /ZCC/);
      let actualEnvironment = vscode.workspace.getConfiguration('cmake', folder.uri).get('environment');
      assert.equal(actualEnvironment.HPM_SDK_TOOLCHAIN_VARIANT, 'zcc');
      assert.equal(path.resolve(actualEnvironment.GNURISCV_TOOLCHAIN_PATH), path.resolve(process.env.HPM_EXPLORER_TEST_ZCC_PATH));
      await api.execute('apply');
      assert.equal(vscode.workspace.getConfiguration('cmake', folder.uri).get('environment').HPM_SDK_TOOLCHAIN_VARIANT, 'zcc');
      const gcc = await api.execute('saveEnvironment', { values: { ...environmentValues, HPM_SDK_TOOLCHAIN_VARIANT: 'zcc' } });
      assert.equal(gcc.valid, true, JSON.stringify(gcc.errors));
      assert.equal(gcc.values.HPM_SDK_TOOLCHAIN_VARIANT, 'gcc');
      record('the installed ZCC compiler is recognized from its directory, persisted as zcc, and switching back restores gcc');
    }

    const selectedPackage = api.getState().environment.packageRoot;
    const resetToPackage = await api.execute('detectEnvironment', { packageRoot: selectedPackage, scan: true });
    assert.equal(resetToPackage.valid, true, JSON.stringify(resetToPackage.errors));
    for (const key of ['GNURISCV_TOOLCHAIN_PATH','CMAKE','NINJA','PYTHON3','OPENOCD']) assert.equal(resetToPackage.sources[key], 'package');
    const customPython = await api.execute('saveEnvironment', { values: { ...resetToPackage.values, PYTHON3: environmentValues.PYTHON3 }, changedFields: ['PYTHON3'] });
    assert.equal(customPython.valid, true, JSON.stringify(customPython.errors));
    assert.equal(customPython.sources.PYTHON3, 'manual');
    assert.equal(customPython.sources.NINJA, 'package');
    const keptPython = await api.execute('detectEnvironment', { values: customPython.values, changedFields: [], scan: true });
    assert.equal(keptPython.valid, true, JSON.stringify(keptPython.errors));
    assert.equal(path.resolve(keptPython.values.PYTHON3), path.resolve(environmentValues.PYTHON3));
    assert.equal(keptPython.sources.PYTHON3, 'manual');
    const resetAgain = await api.execute('detectEnvironment', { packageRoot: selectedPackage, scan: true });
    assert.equal(resetAgain.valid, true, JSON.stringify(resetAgain.errors));
    assert.equal(resetAgain.sources.PYTHON3, 'package');
    assert.equal(path.resolve(resetAgain.values.HPM_SDK_BASE).toLowerCase(), path.resolve(folder.uri.fsPath).toLowerCase());
    record('manual field overrides survive rescanning and selecting a package refreshes tools while preserving the SDK');
    await api.execute('build');
    await assertEnvironmentInherited(api.getState().buildDirectory, folder.uri.fsPath);
    record('valid environment creates settings.json and selected tools build successfully');
    const alternateSdk = path.join(folder.uri.fsPath,'alternate-sdk');
    await fs.mkdir(alternateSdk,{recursive:true});
    for(const directory of ['cmake','boards','soc','scripts','samples']) await fs.cp(path.join(folder.uri.fsPath,directory),path.join(alternateSdk,directory),{recursive:true});
    const switched = await api.execute('saveEnvironment',{values:{...environmentValues,HPM_SDK_BASE:alternateSdk}});
    assert.equal(switched.valid,true,JSON.stringify(switched.errors));
    assert.equal(path.resolve(api.getState().workspace.path),alternateSdk);
    assert.equal(path.resolve(api.getState().buildDirectory),path.join(alternateSdk,'build'));
    await api.execute('build');
    await assertEnvironmentInherited(api.getState().buildDirectory, alternateSdk);
    record('selected SDK controls catalog, build directory and both process environments');

    await api.execute('restoreSettings');
    cmake = vscode.workspace.getConfiguration('cmake', folder.uri);
    assert.equal(cmake.get('sourceDirectory'), backup.values.sourceDirectory.value);
    assert.deepEqual(cmake.get('configureArgs'), ['-DBOARD=hpm5100evk', '-DHPM_BUILD_TYPE=flash_xip', '-DFEATURE=ON']);
    assert.equal(cmake.get('configureSettings').KEEP_ME, 'yes');
    record('real VS Code settings restoration');
    if (vscode.workspace.workspaceFile) {
      const other = vscode.workspace.workspaceFolders[1];
      assert.equal(vscode.workspace.getConfiguration('cmake', other.uri).get('sourceDirectory'), '${workspaceFolder}');
      record('multi-root settings stay scoped to the selected SDK folder');
    }
    await fs.writeFile(reportFile, JSON.stringify({ passed: true, checks }, null, 2));
  } catch (error) {
    await fs.writeFile(reportFile, JSON.stringify({ passed: false, checks, error: error.stack || String(error) }, null, 2));
    throw error;
  }
}

module.exports = { run };
