'use strict';

const { t, configureLanguage, getLanguage, resolveLanguage } = require('./i18n');
const { LanguagePreference } = require('./language-preference');

const vscode = require('vscode');
const fs = require('node:fs/promises');
const path = require('node:path');
const catalog = require('./catalog');
const project = require('./project');
const projectCreator = require('./project-creator');
const { withSampleLabels } = require('./sample-labels');
const configuration = require('./configuration');
const { assessBuild, validateBuildDirectory, writeBuildState, verifyConfiguredBuild } = require('./build-state');
const { parseCache } = require('./build-state');
const { checkCompatibility, isExcludedTarget } = require('./compatibility');
const { createStatusBar } = require('./status-bar');
const { renderHtml } = require('./webview');
const environmentTools = require('./environment');
const { EnvironmentView } = require('./environment-view');
const { EnvironmentSetup } = require('./environment-setup');
const { LABELS, VARIANTS, inspectToolchain } = require('./toolchains');
const { DebugView } = require('./debug-view');
const { pickPath } = require('./path-picker');
const toolDownloads = require('./tool-downloads');
const extensions = require('./extensions');

const PREFIX = 'hpmExplorer.';
const BACKUP_NAME = 'hpm-explorer.settings-backup.json';

class Explorer {
  constructor(context) {
    this.languagePreference = new LanguagePreference(context, vscode);
    configureLanguage(this.languagePreference.read(), vscode.env.language);
    this.context = context;
    this.views = new Set();
    this.samples = [];
    this.boards = [];
    this.modes = [];
    this.compatibility = {};
    this.compatibilityCache = new Map();
    this.checkingCompatibility = false;
    this.compatibilityWarning = '';
    this.selection = { sampleId: '', board: '', memory: 'flash_xip', buildType: 'Debug', toolchain: '' };
    this.saved = { recent: [], favorites: [], selections: {}, manual: [] };
    this.busy = false;
    this.scanning = false;
    this.message = '';
    this.error = false;
    this.lastConfigured = '';
    this.workspaceInfo = null;
    this.workspaceKind = '';
    this.folderIsSdk = false;
    this.sdkRootValue = '';
    this.projectInfos = new Map();
    this.output = vscode.window.createOutputChannel('HPM SDK Explorer');
    this.debugView = new DebugView(this, context, vscode);
    this.status = createStatusBar(vscode, context);
    this.environmentSetup = new EnvironmentSetup(this, context, vscode);
    context.subscriptions.push(this.output);
    this.ready = this.initialize().then(() => this.environmentSetup.startup()).catch(error => {
      this.error = true;
      this.message = error.message || String(error);
      this.output.appendLine(t("初始化失败：{0}", this.message));
      this.publish();
    });
  }

  get cmake() { return vscode.workspace.getConfiguration('cmake', this.folder?.uri); }
  get sdkRoot() {
    if (!this.folder) return '';
    if (this.sdkRootValue) return this.sdkRootValue;
    const sdk = vscode.workspace.getConfiguration('hpmExplorer', this.folder.uri).get('sdkPath', '');
    if (sdk) return path.resolve(this.folder.uri.fsPath, configuration.expandPath(sdk, this.folder.uri.fsPath));
    return this.folderIsSdk ? this.folder.uri.fsPath : '';
  }
  get isSdkWorkspace() { return this.workspaceKind === 'sdk'; }
  get isProjectWorkspace() { return this.workspaceKind === 'project'; }
  get target() { return vscode.workspace.workspaceFile ? vscode.ConfigurationTarget.WorkspaceFolder : vscode.ConfigurationTarget.Workspace; }
  get scope() { return vscode.workspace.workspaceFile ? 'workspaceFolderValue' : 'workspaceValue'; }
  get selectedSample() { return this.samples.find(sample => sample.id === this.selection.sampleId); }
  get selectedBoard() { return this.boards.find(board => board.name === this.selection.board); }
  get storageKey() { return `sdk:${this.folder?.uri.toString()}`; }
  get backupPath() { return path.join(this.folder.uri.fsPath, '.vscode', BACKUP_NAME); }

  cmakeValues() {
    return Object.fromEntries(configuration.MANAGED_SETTINGS.map(key => [key, this.cmake.get(key)]));
  }

  currentProjectConfig() {
    return this.selectedSample ? this.projectInfos.get(this.selectedSample.id) || null : null;
  }

  environmentProjectRoot() {
    if (!this.folder || this.workspaceKind !== 'project') return '';
    return this.selectedSample?.directory || this.workspaceInfo?.apps?.[0]?.directory || '';
  }

  plan() {
    if (!this.folder || !this.selectedSample || !this.selectedBoard || !this.sdkRoot) return null;
    const projectRoot = this.workspaceKind === 'project' ? this.selectedSample.directory : '';
    return configuration.createPlan(this.sdkRoot, {
      sample: this.selectedSample, board: this.selectedBoard, memory: this.selection.memory,
      buildType: this.selection.buildType, toolchain: this.selection.toolchain
    }, this.cmakeValues(), { projectRoot });
  }

  snapshot() {
    const plan = this.plan();
    const kind = this.workspaceKind || '';
    const sdkRoot = this.sdkRoot;
    const samples = this.samples.map(sample => ({ ...sample, compatibility: this.compatibility[sample.id] ? { ...this.compatibility[sample.id], reason: t(this.compatibility[sample.id].reason) } : {
      status: sample.metadata ? 'unknown' : 'unrestricted', reason: sample.metadata ? t("板卡依赖待验证") : t("无板卡依赖声明"), excludedTargets: []
    } }));
    const projectConfig = kind === 'project' ? this.currentProjectConfig() : null;
    const projectWarnings = [...(projectConfig?.warnings || [])].map(warning => t(warning));
    if (projectConfig?.fixedBoard && !this.boards.some(board => board.name === projectConfig.fixedBoard)) projectWarnings.push(t("工程 CMakeLists.txt 固定使用开发板 {0}，但当前 SDK 或板卡搜索路径中未找到该板卡。", projectConfig.fixedBoard));
    if (projectConfig?.fixedMemory && this.modes.length && !this.modes.some(mode => mode.name === projectConfig.fixedMemory)) projectWarnings.push(t("工程 CMakeLists.txt 固定使用运行模式 {0}，但当前 SDK 不支持该模式。", projectConfig.fixedMemory));
    const workspace = this.folder ? {
      name: kind === 'sdk' && sdkRoot ? path.basename(sdkRoot) : path.basename(this.folder.uri.fsPath),
      path: kind === 'sdk' && sdkRoot ? sdkRoot : this.folder.uri.fsPath,
      kind, workspacePath: this.folder.uri.fsPath,
      sdk: sdkRoot ? { name: path.basename(sdkRoot), path: sdkRoot } : null
    } : null;
    return {
      workspace, workspaceKind: kind, sdkRoot, sdkConfigured: !!sdkRoot,
      project: kind === 'project' && projectConfig ? {
        localized: !!projectConfig.localized, localizedDirectory: projectConfig.localizedDirectory || '',
        fixedBoard: projectConfig.fixedBoard || '', fixedMemory: projectConfig.fixedMemory || '',
        boardSearchPaths: projectConfig.boardSearchPaths || [], warnings: projectWarnings,
        appName: projectConfig.appName || ''
      } : { localized: false, localizedDirectory: '', fixedBoard: '', fixedMemory: '', boardSearchPaths: [], warnings: projectWarnings, appName: '' },
      language: getLanguage(), workspaceAvailable: !!vscode.workspace.workspaceFolders?.length, environment: this.environmentSetup?.state,
      samples, boards: this.boards, modes: this.modes, selection: this.selection,
      compatibilitySummary: {
        unsupported: samples.filter(sample => sample.compatibility.status === 'unsupported').length,
        unknown: samples.filter(sample => sample.compatibility.status === 'unknown').length
      },
      checkingCompatibility: this.checkingCompatibility, compatibilityWarning: t(this.compatibilityWarning),
      favorites: this.saved.favorites, recent: this.saved.recent, toolchain: this.selection.toolchain,
      toolchainVariant: this.environmentSetup?.state?.values?.HPM_SDK_TOOLCHAIN_VARIANT || this.cmake.get('environment', {})?.HPM_SDK_TOOLCHAIN_VARIANT || 'gcc',
      buildDirectory: plan?.buildDirectory || '', applied: configuration.matchesPlan(plan, this.cmakeValues()),
      configured: !!plan && configuration.matchesPlan(plan, this.cmakeValues()) && JSON.stringify(plan) === this.lastConfigured,
      busy: this.busy, scanning: this.scanning, message: t(this.message), error: this.error,
      debug: this.folder ? this.debugView.summary() : null
    };
  }

  publish() {
    const state = this.snapshot();
    for (const view of this.views) void view.webview.postMessage({ type: 'state', state });
    this.status.update(state);
  }

  async detectWorkspaceContext(folder) {
    if (!folder) {
      this.folderIsSdk = false;
      this.sdkRootValue = '';
      this.workspaceKind = '';
      this.workspaceInfo = { kind: 'empty', workspaceRoot: '', sdkRoot: '', folderIsSdk: false, apps: [] };
      return;
    }
    const workspaceRoot = folder.uri.fsPath;
    const settings = vscode.workspace.getConfiguration('hpmExplorer', folder.uri);
    const cmake = vscode.workspace.getConfiguration('cmake', folder.uri);
    const folderIsSdk = await project.isSdkRoot(workspaceRoot);
    const candidates = [];
    const addCandidate = value => {
      if (!value) return;
      const resolved = path.resolve(workspaceRoot, configuration.expandPath(String(value), workspaceRoot));
      if (!candidates.includes(resolved)) candidates.push(resolved);
    };
    addCandidate(settings.get('sdkPath', ''));
    const environment = environmentTools.mergeEnvironment(process.env, cmake.get('environment', {}), cmake.get('configureEnvironment', {}));
    addCandidate(environment.HPM_SDK_BASE || environment.hpm_sdk_base);
    addCandidate(this.environmentSetup?.state?.values?.HPM_SDK_BASE);
    if (folderIsSdk) addCandidate(workspaceRoot);
    let sdkRoot = '';
    for (const candidate of candidates) {
      if (await project.isSdkRoot(candidate)) { sdkRoot = candidate; break; }
    }
    const apps = folderIsSdk ? [] : await project.scanProjectApplications(workspaceRoot);
    const kind = folderIsSdk ? 'sdk' : apps.length ? 'project' : 'empty';
    this.folderIsSdk = folderIsSdk;
    this.sdkRootValue = sdkRoot;
    this.workspaceKind = kind;
    this.workspaceInfo = { kind, workspaceRoot, sdkRoot, folderIsSdk, apps };
  }

  async readBuildCache() {
    const candidates = [];
    if (this.workspaceKind === 'project' && this.selectedSample) candidates.push(path.join(this.selectedSample.directory, 'build', 'CMakeCache.txt'));
    if (this.sdkRoot) candidates.push(path.join(this.sdkRoot, 'build', 'CMakeCache.txt'));
    for (const candidate of candidates) {
      const cache = parseCache(await catalog.readText(candidate));
      if (Object.keys(cache).length) return cache;
    }
    return {};
  }

  async initialize(preferred) {
    const folders = vscode.workspace.workspaceFolders || [];
    const savedUri = this.context.workspaceState.get('activeWorkspace') || this.context.workspaceState.get('activeSdk');
    let folder = preferred || folders.find(item => item.uri.toString() === savedUri);
    if (!folder) {
      for (const candidate of folders) {
        if (await project.isSdkRoot(candidate.uri.fsPath) || (await project.scanProjectApplications(candidate.uri.fsPath)).length) { folder = candidate; break; }
      }
    }
    if (!folder) folder = folders[0];
    this.folder = folder;
    await this.detectWorkspaceContext(folder);
    if (!this.folder) { this.publish(); return; }
    this.saved = { recent: [], favorites: [], selections: {}, manual: [], ...this.context.workspaceState.get(this.storageKey, {}) };
    const cmake = this.cmakeValues();
    const definitions = { ...(cmake.configureSettings || {}), ...configuration.getDefinitions(cmake.configureArgs || []) };
    const environment = environmentTools.mergeEnvironment(process.env, this.cmake.get('environment', {}), cmake.configureEnvironment);
    const source = Array.isArray(cmake.sourceDirectory) ? cmake.sourceDirectory[0] : cmake.sourceDirectory;
    const root = this.sdkRoot;
    const currentSource = typeof source === 'string' ? catalog.slash(path.resolve(this.folder.uri.fsPath, configuration.expandPath(source, this.folder.uri.fsPath, environment))) : '';
    this.selection = {
      sampleId: currentSource, board: definitions.BOARD || '', memory: definitions.HPM_BUILD_TYPE || 'flash_xip',
      buildType: String(definitions.CMAKE_BUILD_TYPE || 'Debug').toLowerCase() === 'release' ? 'Release' : 'Debug',
      toolchain: configuration.expandPath(environment.GNURISCV_TOOLCHAIN_PATH || '', root, environment),
      ...this.saved.selection
    };
    this.lastApplied = this.saved.lastApplied || '';
    await this.refresh();
    await this.debugView.syncSafely();
    const plan = this.plan();
    this.lastConfigured = '';
    if (plan && configuration.matchesPlan(plan, this.cmakeValues())) {
      try { await verifyConfiguredBuild(root, plan); this.lastConfigured = JSON.stringify(plan); }
      catch { /* Keep the pending indicator when settings/cache point to another sample. */ }
    }
    this.publish();
  }

  async refresh() {
    if (!this.folder) { await this.detectWorkspaceContext(null); this.samples = []; this.boards = []; this.modes = []; this.publish(); return; }
    this.scanning = true;
    this.debugView.invalidate();
    this.publish();
    try {
      await this.detectWorkspaceContext(this.folder);
      const root = this.sdkRoot;
      const settings = vscode.workspace.getConfiguration('hpmExplorer', this.folder.uri);
      const kind = this.workspaceKind;
      const definitions = { ...this.cmake.get('configureSettings', {}), ...configuration.getDefinitions(this.cmake.get('configureArgs', [])) };
      const boardBase = kind === 'sdk' && root ? root : this.folder.uri.fsPath;
      const extraBoards = [];
      for (const value of settings.get('boardSearchPaths', [])) {
        const expanded = configuration.expandPath(String(value || ''), boardBase);
        if (expanded) extraBoards.push(path.resolve(boardBase, expanded));
      }
      if (definitions.BOARD_SEARCH_PATH) {
        const expanded = configuration.expandPath(String(definitions.BOARD_SEARCH_PATH), boardBase);
        if (expanded) extraBoards.push(path.resolve(boardBase, expanded));
      }
      this.projectInfos = new Map();
      let sampleResult = { samples: [], warnings: [] };
      if (kind === 'sdk' && root) {
        const expand = value => configuration.expandPath(value, root);
        sampleResult = await catalog.scanSamples(root, settings.get('sampleRoots', ['samples', 'unit_test']).map(expand));
        for (const directory of this.saved.manual) {
          if (!sampleResult.samples.some(sample => sample.directory === directory) && catalog.isApplication(await catalog.readText(path.join(directory, 'CMakeLists.txt')))) sampleResult.samples.push(await catalog.describeSample(root, directory));
        }
      } else if (kind === 'project') {
        const apps = this.workspaceInfo?.apps || [];
        for (const app of apps) {
          const info = await project.inspectProject(app.directory);
          if (info) {
            this.projectInfos.set(app.id, info);
            for (const boardPath of info.boardSearchPaths) if (!extraBoards.includes(boardPath)) extraBoards.push(boardPath);
          }
        }
        sampleResult = { samples: apps, warnings: [] };
      }
      let boardResult = { boards: [], warnings: [] };
      let modes = [];
      if (root && await project.isSdkRoot(root)) {
        [boardResult, modes] = await Promise.all([catalog.scanBoards(root, [...new Set(extraBoards)]), catalog.loadModes(root)]);
      }
      this.samples = withSampleLabels(sampleResult.samples);
      this.boards = boardResult.boards;
      this.modes = modes;
      if (kind === 'sdk') {
        if (!this.selectedSample) this.selection.sampleId = this.samples.find(sample => sample.relativePath === 'samples/hello_world')?.id || this.samples[0]?.id || '';
        if (!this.selection.board) this.selection.board = this.boards.find(board => board.name === 'hpm5100evk')?.name || this.boards[0]?.name || '';
        if (!this.modes.some(mode => mode.name === this.selection.memory)) this.selection.memory = this.modes[0]?.name || 'ram';
      } else if (kind === 'project') {
        if (!this.selectedSample) {
          const rootApp = this.samples.find(sample => sample.directory === this.folder.uri.fsPath);
          this.selection.sampleId = rootApp?.id || this.samples[0]?.id || '';
        }
        const config = this.currentProjectConfig();
        if (config?.fixedBoard && this.boards.some(board => board.name === config.fixedBoard)) this.selection.board = config.fixedBoard;
        if (!this.selection.board) this.selection.board = this.boards.find(board => board.name === 'hpm5100evk')?.name || this.boards[0]?.name || '';
        if (config?.fixedMemory && this.modes.some(mode => mode.name === config.fixedMemory)) this.selection.memory = config.fixedMemory;
        if (!this.modes.some(mode => mode.name === this.selection.memory)) this.selection.memory = this.modes[0]?.name || 'ram';
      } else {
        this.selection.sampleId = '';
        if (!this.selection.board) this.selection.board = this.boards.find(board => board.name === 'hpm5100evk')?.name || this.boards[0]?.name || '';
        if (!this.modes.some(mode => mode.name === this.selection.memory)) this.selection.memory = this.modes[0]?.name || 'ram';
      }
      this.compatibilityCache.clear();
      if (kind !== 'empty' && root) await this.refreshCompatibility();
      else { this.compatibility = {}; this.compatibilityWarning = ''; }
      for (const warning of [...sampleResult.warnings, ...boardResult.warnings]) this.output.appendLine(warning);
      if (kind === 'empty') this.message = t("当前工作区还没有 HPM SDK 工程，点击“新建 HPM SDK 工程”开始。");
      else if (!root) this.message = t("请先配置 HPM SDK 环境，再构建当前工程。");
      else if (!this.samples.length) this.message = t("没有发现示例。请检查 HPM SDK Explorer 的 sampleRoots 设置，或右键示例目录添加。");
      await this.persist();
    } finally { this.scanning = false; this.publish(); }
  }

  async refreshCompatibility() {
    this.compatibility = {};
    this.compatibilityWarning = '';
    const root = this.sdkRoot;
    if (!this.folder || !this.selectedBoard || !root) return;
    const key = this.selectedBoard.directory;
    const cached = this.compatibilityCache.get(key);
    if (cached) { this.compatibility = cached.results; this.compatibilityWarning = cached.warning; return; }
    this.checkingCompatibility = true;
    const previousMessage = this.message;
    const checkingMessage = t("正在检查 {0} 的示例兼容性…", this.selection.board);
    this.message = checkingMessage;
    this.publish();
    try {
      const settings = vscode.workspace.getConfiguration('hpmExplorer', this.folder.uri);
      const cache = await this.readBuildCache();
      const environment = environmentTools.mergeEnvironment(process.env, this.cmake.get('environment', {}), this.cmake.get('configureEnvironment', {}));
      const expandBase = this.workspaceKind === 'project' ? this.folder.uri.fsPath : root;
      for (const name of Object.keys(environment)) if (typeof environment[name] === 'string') environment[name] = configuration.expandPath(environment[name], expandBase);
      const pythonPath = settings.get('pythonPath', '') || (this.cmake.get('configureSettings', {}) || {}).PYTHON_EXECUTABLE || cache.python_exec || cache.PYTHON_EXECUTABLE || '';
      const result = await checkCompatibility(root, this.selectedBoard, this.samples, { pythonPath: configuration.expandPath(pythonPath, expandBase), environment });
      this.compatibility = result.results;
      this.compatibilityWarning = result.warning;
      this.compatibilityCache.set(key, result);
      if (result.warning) this.output.appendLine(result.warning);
    } finally {
      this.checkingCompatibility = false;
      if (this.message === checkingMessage) this.message = previousMessage;
      this.publish();
    }
  }

  pluginSettingsSnapshot() {
    const settings = vscode.workspace.getConfiguration('hpmExplorer', this.folder?.uri);
    return Object.fromEntries(environmentTools.PLUGIN_KEYS.map(key => {
      const value = settings.inspect(key)?.[this.scope];
      return [key, value === undefined ? { exists: false } : { exists: true, value }];
    }));
  }

  openEnvironment() {
    if (!this.environmentView) this.environmentView = new EnvironmentView(this, this.context, vscode);
    this.environmentView.open();
  }

  async getEnvironmentDraft(restoreDraft = true, includeDetected = true) {
    const folder = this.folder || vscode.workspace.workspaceFolders?.[0];
    const scope = folder?.uri;
    const cmake = vscode.workspace.getConfiguration('cmake', scope);
    const settings = vscode.workspace.getConfiguration('hpmExplorer', scope);
    const workspaceRoot = folder?.uri.fsPath || process.cwd();
    const environment = environmentTools.mergeEnvironment(process.env, cmake.get('environment', {}), cmake.get('configureEnvironment', {}));
    const cache = await this.readBuildCache();
    const configure = cmake.get('configureSettings', {}) || {};
    const draft = {
      HPM_SDK_BASE: this.sdkRoot || settings.get('sdkPath', '') || '',
      GNURISCV_TOOLCHAIN_PATH: this.selection.toolchain || environment.GNURISCV_TOOLCHAIN_PATH || '',
      CMAKE: cmake.get('cmakePath', 'cmake') || environment.CMAKE || 'cmake', NINJA: configure.CMAKE_MAKE_PROGRAM || cache.CMAKE_MAKE_PROGRAM || environment.NINJA || 'ninja',
      PYTHON3: settings.get('pythonPath', '') || configure.python_exec || configure.PYTHON_EXECUTABLE || cache.python_exec || cache.PYTHON_EXECUTABLE || environment.PYTHON3 || (process.platform === 'win32' ? 'python' : 'python3'),
      OPENOCD: settings.get('openocdPath', '') || environment.OPENOCD || 'openocd',
      HPM_SDK_TOOLCHAIN_VARIANT: environment.HPM_SDK_TOOLCHAIN_VARIANT || 'gcc'
    };
    await Promise.all(Object.entries(environmentTools.TOOL_NAMES).map(async ([key, names]) => {
      draft[key] = await environmentTools.resolveExecutable(draft[key], names, { workspaceRoot, environment }) || (key === 'OPENOCD' && draft[key] === 'openocd' ? '' : draft[key]);
    }));
    const detected = includeDetected ? this.environmentSetup?.state : null;
    return { values: { ...draft, ...(detected?.values || {}), ...(restoreDraft ? this.context.workspaceState.get('environmentDraft', {}) : {}) }, packages: detected?.packages || [], selectedPackage: detected?.packageRoot || '', validation: detected?.status === 'missing' || detected?.status === 'ready' ? detected : null, workspaceRoot, cmakeToolsInstalled: !!vscode.extensions.getExtension('ms-vscode.cmake-tools'), extensions: extensions.status(vscode), downloads: toolDownloads.availability(), defaultInstallRoot: toolDownloads.defaultInstallRoot(), ...this.environmentRegistration() };
  }

  targetTriplet() {
    const cmake = vscode.workspace.getConfiguration('cmake', this.folder?.uri || vscode.workspace.workspaceFolders?.[0]?.uri);
    return { ...(cmake.get('configureSettings', {}) || {}), ...configuration.getDefinitions(cmake.get('configureArgs', [])) }.CUSTOM_TARGET_TRIPLET || 'riscv32-unknown-elf';
  }

  async validateEnvironment(values, options = {}) {
    const folder = this.folder || vscode.workspace.workspaceFolders?.[0];
    const cmake = vscode.workspace.getConfiguration('cmake', folder?.uri);
    const definitions = { ...(cmake.get('configureSettings', {}) || {}), ...configuration.getDefinitions(cmake.get('configureArgs', [])) };
    return environmentTools.validateEnvironment(values, {
      workspaceRoot: folder?.uri.fsPath || process.cwd(), triplet: definitions.CUSTOM_TARGET_TRIPLET || 'riscv32-unknown-elf',
      environment: this.environmentSetup.variables, strictVariant: !!options.strictVariant
    });
  }

  environmentRegistration() {
    const settings = vscode.workspace.getConfiguration('hpmExplorer', this.folder?.uri || vscode.workspace.workspaceFolders?.[0]?.uri);
    const missing = environmentTools.PLUGIN_KEYS.filter(key => settings.inspect(key)?.defaultValue === undefined);
    return { reloadRequired: missing.length > 0, message: missing.length ? t("插件升级后的配置项尚未载入，请重新加载窗口后保存。") : '', missing };
  }

  async saveEnvironment(values, { validation } = {}) {
    const registration = this.environmentRegistration();
    if (registration.reloadRequired) {
      this.output.appendLine(t("保存前检查：配置项未载入 {0}；请重新加载窗口。", registration.missing.map(key => PREFIX + key).join(', ')));
      return { valid: false, reloadRequired: true, values, errors: { _global: registration.message } };
    }
    const checked = validation || await this.validateEnvironment(values);
    if (!checked.valid) return checked;
    const folder = this.folder || vscode.workspace.workspaceFolders?.[0];
    if (!folder) return { ...checked, valid: false, errors: { _global: t("请先在 VS Code 中打开一个工作区文件夹，再保存环境。") } };
    if (!vscode.extensions.getExtension('ms-vscode.cmake-tools')) return { ...checked, valid: false, errors: { _global: t("请先安装 CMake Tools（可在环境配置页面点击“安装依赖插件”自动下载）。") } };
    this.folder = folder;
    const settingsExisted = !!(await fs.stat(path.join(folder.uri.fsPath, '.vscode/settings.json')).catch(() => null))?.isFile();
    await this.ensureBackup();
    const before = configuration.snapshotSettings(this.cmake, this.scope);
    const pluginBefore = this.pluginSettingsSnapshot();
    const settings = vscode.workspace.getConfiguration('hpmExplorer', folder.uri);
    const normalized = checked.values;
    const initialProjectRoot = await project.isSdkRoot(folder.uri.fsPath) ? '' : await project.findPrimaryProjectDirectory(folder.uri.fsPath);
    try {
      const plan = environmentTools.createEnvironmentPlan(normalized, this.cmakeValues(), { projectRoot: initialProjectRoot });
      await configuration.applyPlan(this.cmake, plan, this.target, this.scope, { force: !settingsExisted });
      await settings.update('sdkPath', normalized.HPM_SDK_BASE, this.target);
      await settings.update('pythonPath', normalized.PYTHON3, this.target);
      await settings.update('openocdPath', normalized.OPENOCD, this.target);
      this.saved.selection = { ...this.selection, toolchain: normalized.GNURISCV_TOOLCHAIN_PATH };
      await this.context.workspaceState.update(this.storageKey, this.saved);
      await this.initialize(folder);
      this.lastConfigured = '';
      if (this.selectedSample && this.selectedBoard && this.compatibility[this.selection.sampleId]?.status !== 'unsupported' && !isExcludedTarget(this.compatibility[this.selection.sampleId], this.selection.memory, this.selection.buildType)) await this.apply();
      const projectRoot = this.environmentProjectRoot() || initialProjectRoot;
      if (!configuration.matchesPlan(environmentTools.createEnvironmentPlan(normalized, this.cmakeValues(), { projectRoot }), this.cmakeValues())) throw new Error(t("环境设置未能完整写入，请稍后重试。"));
      await this.context.workspaceState.update('environmentDraft', undefined);
      this.message = this.workspaceKind === 'empty'
        ? t("SDK 环境已保存。当前工作区还没有 HPM SDK 工程，可点击“新建 HPM SDK 工程”创建工程。")
        : t("SDK 环境已保存。点击“仅配置”或“配置并编译”使用新的环境。");
      const result = { ...checked, saved: true, message: t("已保存到 {0}/.vscode/settings.json", folder.uri.fsPath) };
      await this.environmentSetup.report(result, false);
      return result;
    } catch (error) {
      await configuration.restoreSnapshot(this.cmake, before, this.target);
      for (const key of environmentTools.PLUGIN_KEYS) {
        const current = settings.inspect(key)?.[this.scope];
        const previous = pluginBefore[key].exists ? pluginBefore[key].value : undefined;
        if (current !== previous) await settings.update(key, previous, this.target);
      }
      await this.initialize(folder);
      throw error;
    }
  }

  async persist() {
    this.saved.selection = { ...this.selection };
    this.saved.lastApplied = this.lastApplied || '';
    if (this.selectedSample) this.saved.selections[this.selection.sampleId] = {
      board: this.selection.board, memory: this.selection.memory, buildType: this.selection.buildType
    };
    await this.context.workspaceState.update(this.storageKey, this.saved);
  }

  async chooseSample(id) {
    const sample = this.samples.find(item => item.id === id);
    if (!sample) throw new Error(t("示例已不存在，请刷新列表。"));
    const { board: _savedBoard, ...preferences } = this.saved.selections[id] || {};
    this.selection = { ...this.selection, ...preferences, sampleId: id };
    const config = this.workspaceKind === 'project' ? this.projectInfos.get(id) : null;
    if (config?.fixedBoard && this.boards.some(board => board.name === config.fixedBoard)) this.selection.board = config.fixedBoard;
    if (config?.fixedMemory && this.modes.some(mode => mode.name === config.fixedMemory)) this.selection.memory = config.fixedMemory;
    this.saved.recent = [id, ...this.saved.recent.filter(item => item !== id)].slice(0, 20);
    this.message = this.workspaceKind === 'project' ? t("已选择当前工程。点击“应用选择”同步设置，或直接配置并编译。") : t("已选择示例。点击“应用选择”同步设置，或直接配置并编译。");
    this.error = false;
    await this.persist();
  }

  ensureMutableSelection(key) {
    if (this.workspaceKind !== 'project') return;
    const config = this.currentProjectConfig();
    if (key === 'board' && config?.fixedBoard) throw new Error(t("当前工程的 CMakeLists.txt 固定了开发板 {0}，不能在此切换。", config.fixedBoard));
    if (key === 'memory' && config?.fixedMemory) throw new Error(t("当前工程的 CMakeLists.txt 固定了运行模式 {0}，不能在此切换。", config.fixedMemory));
  }

  async chooseValue(key, value, allowed) {
    if (!allowed.includes(value)) throw new Error(t("无效的配置选项，请刷新后重试。"));
    this.ensureMutableSelection(key);
    this.selection[key] = value;
    if (key === 'board') { await this.debugView.syncSafely(); await this.refreshCompatibility(); }
    this.message = t("配置已暂存，应用或构建时生效。");
    this.error = false;
    await this.persist();
  }

  renderView(view) {
    const media = vscode.Uri.joinPath(this.context.extensionUri, 'media');
    view.webview.options = { enableScripts: true, localResourceRoots: [media] };
    view.webview.html = renderHtml({
      cssUri: view.webview.asWebviewUri(vscode.Uri.joinPath(media, 'main.css')).toString(),
      scriptUri: view.webview.asWebviewUri(vscode.Uri.joinPath(media, 'main.js')).toString(), cspSource: view.webview.cspSource, showLanguage: view.viewType !== 'hpmExplorer.dashboard'
    });
  }

  attach(view) {
    this.renderView(view);
    this.views.add(view);
    const listener = view.webview.onDidReceiveMessage(message => {
      if (message?.command === 'ready') { this.publish(); return; }
      void this.execute(message?.command, message).catch(() => {});
    });
    view.onDidDispose(() => { this.views.delete(view); listener.dispose(); });
    this.publish();
  }

  open() {
    if (this.panel) { this.panel.reveal(vscode.ViewColumn.One); return; }
    this.panel = vscode.window.createWebviewPanel('hpmExplorer.dashboard', 'HPM SDK Explorer', vscode.ViewColumn.One, { retainContextWhenHidden: true });
    this.panel.iconPath = vscode.Uri.joinPath(this.context.extensionUri, 'media', 'chip.svg');
    this.panel.onDidDispose(() => { this.panel = undefined; });
    this.attach(this.panel);
  }

  async selectLanguage(value) {
    if (!['auto', 'en', 'zh-cn'].includes(value)) {
      const selected = await vscode.window.showQuickPick([
        { label: t('跟随 VS Code'), description: t('当前界面语言：{0}', vscode.env.language), value: 'auto' },
        { label: 'English', value: 'en' }, { label: '简体中文', value: 'zh-cn' }
      ], { title: t('选择界面语言') });
      if (!selected) return;
      value = selected.value;
    }
    try {
      const result = await this.languagePreference.set(value, () => this.refreshLanguage());
      if (result.error) this.output.appendLine(t('界面语言已保存；VS Code 设置未同步：{0}', result.error));
    } catch (error) {
      const message = t('切换界面语言失败：{0}', error.message || String(error));
      this.output.appendLine(message);
      void vscode.window.showErrorMessage(message);
      throw error;
    }
  }

  refreshLanguage() {
    const preference = this.languagePreference.read();
    if (resolveLanguage(preference, vscode.env.language) === getLanguage()) { this.publish(); return; }
    configureLanguage(preference, vscode.env.language);
    this.modes = this.modes.map(mode => ({ ...mode, description: t(mode.description) }));
    for (const view of this.views) this.renderView(view);
    this.environmentView?.render();
    this.debugView.render();
    this.publish();
  }

  async syncSelection() {
    const plan = this.plan();
    if (plan && configuration.matchesPlan(plan, this.cmakeValues()) && JSON.stringify(plan) === this.lastConfigured) {
      try {
        await verifyConfiguredBuild(this.sdkRoot, plan);
        this.message = t("当前选择已配置。");
        return;
      } catch { /* Cache may have been changed outside this extension. */ }
    }
    await this.runBuild(false);
  }

  async pickSample(id) {
    const projectMode = this.workspaceKind === 'project';
    const candidates = projectMode ? this.samples : this.samples.filter(sample => this.compatibility[sample.id]?.status !== 'unsupported');
    const choice = id ? { id } : await vscode.window.showQuickPick(candidates.map(sample => ({
      label: sample.displayName || sample.name, description: sample.relativePath, id: sample.id
    })), { title: projectMode ? t("HPM SDK · 选择工程") : t("HPM SDK · 选择示例（{0}）", this.selection.board), placeHolder: projectMode ? t("选择当前工作区中的工程") : t("已过滤当前板卡明确不支持的示例；可搜索示例名和路径"), matchOnDescription: true });
    if (choice) { await this.chooseSample(choice.id); await this.syncSelection(); }
  }

  async pickBoard(value) {
    this.ensureMutableSelection('board');
    const choice = value ? { label: value } : await vscode.window.showQuickPick(this.boards.map(board => ({
      label: board.name
    })), { title: t("HPM SDK · 选择开发板"), placeHolder: t("搜索板卡名称") });
    if (choice) { await this.chooseValue('board', choice.label, this.boards.map(board => board.name)); await this.syncSelection(); }
  }

  async pickWorkspace() {
    const folders = vscode.workspace.workspaceFolders || [];
    const choices = await Promise.all(folders.map(async folder => {
      const isSdk = await project.isSdkRoot(folder.uri.fsPath);
      const apps = isSdk ? [] : await project.scanProjectApplications(folder.uri.fsPath);
      const kind = isSdk ? t("HPM SDK 工作区") : apps.length ? t("HPM SDK 工程") : t("空工作区");
      return { label: folder.name, description: `${kind} · ${folder.uri.fsPath}`, folder };
    }));
    const choice = await vscode.window.showQuickPick(choices, { title: t("选择工作区（HPM SDK 或工程目录）") });
    if (!choice) return;
    await this.context.workspaceState.update('activeWorkspace', choice.folder.uri.toString());
    if (await project.isSdkRoot(choice.folder.uri.fsPath)) await this.context.workspaceState.update('activeSdk', choice.folder.uri.toString());
    this.message = '';
    await this.initialize(choice.folder);
  }

  async pickToolchain() {
    const result = await pickPath(vscode, { title: t("选择工具链根目录（其中应包含 bin 文件夹）"), value: this.selection.toolchain, workspaceRoot: this.folder.uri.fsPath, directoriesOnly: true });
    if (!result) return;
    const draft = await this.getEnvironmentDraft(false, false);
    const toolchain = await inspectToolchain(result, { preferred: draft.values.HPM_SDK_TOOLCHAIN_VARIANT, triplet: this.targetTriplet(), workspaceRoot: this.folder.uri.fsPath });
    if (!toolchain.variant) throw new Error(toolchain.error);
    const detected = await this.environmentSetup.detect({ values: { ...draft.values, GNURISCV_TOOLCHAIN_PATH: toolchain.root, HPM_SDK_TOOLCHAIN_VARIANT: toolchain.variant }, changedFields: ['GNURISCV_TOOLCHAIN_PATH', 'HPM_SDK_TOOLCHAIN_VARIANT'] });
    this.message = detected.valid ? t("已选择 {0} 并保存环境。", toolchain.label) : t("工具链已识别，请打开环境配置补齐其他项目。");
  }

  async pickCompiler(value) {
    const draft = await this.getEnvironmentDraft(false, false);
    const current = this.environmentSetup?.state?.values?.HPM_SDK_TOOLCHAIN_VARIANT || draft.values.HPM_SDK_TOOLCHAIN_VARIANT || 'gcc';
    let variant = typeof value === 'string' ? value : '';
    if (!variant) {
      const choice = await vscode.window.showQuickPick(VARIANTS.map(item => ({
        label: LABELS[item] || item,
        description: item === current ? `${item} · ${t("当前")}` : item,
        variant: item
      })), { title: t("HPM SDK · 选择编译器"), placeHolder: t("当前编译器：{0}", LABELS[current] || current) });
      if (!choice) return;
      variant = choice.variant;
    }
    if (!VARIANTS.includes(variant)) throw new Error(t("请选择 GCC、ZCC 或 Andes 工具链类型。"));
    const detected = await this.environmentSetup.detect({
      values: { ...draft.values, HPM_SDK_TOOLCHAIN_VARIANT: variant },
      changedFields: ['HPM_SDK_TOOLCHAIN_VARIANT'], strictVariant: true
    });
    const label = LABELS[variant] || variant;
    this.message = detected.valid
      ? t("已切换编译器：{0}", label)
      : t("编译器已设为 {0}，请打开环境配置完成缺失项的下载或设置。", label);
    this.error = false;
    await this.persist();
    this.publish();
    return detected;
  }

  async setFromExplorer(uri) {
    if (!uri?.fsPath) return;
    const stat = await fs.stat(uri.fsPath);
    const directory = stat.isDirectory() ? uri.fsPath : path.dirname(uri.fsPath);
    if (!catalog.isApplication(await catalog.readText(path.join(directory, 'CMakeLists.txt')))) throw new Error(t("请选择直接调用 find_package(hpm-sdk ...) 的示例工程目录。"));
    const sample = await catalog.describeSample(this.sdkRoot, directory);
    if (!this.samples.some(item => item.id === sample.id)) {
      this.samples = withSampleLabels([...this.samples, sample]); this.saved.manual = [...new Set([...this.saved.manual, directory])];
      this.compatibilityCache.clear(); await this.refreshCompatibility();
    }
    await this.chooseSample(sample.id);
    this.open();
  }

  async validateSelection(requireToolchain) {
    if (!this.folder || !this.sdkRoot) throw new Error(t("请先配置 HPM SDK 环境，再构建当前工程。"));
    if (!this.selectedSample || !this.selectedBoard) throw new Error(t("请先选择有效的示例或工程以及开发板。"));
    if (!catalog.isApplication(await catalog.readText(path.join(this.selectedSample.directory, 'CMakeLists.txt')))) throw new Error(t("示例入口已被移除或不再引用 hpm-sdk，请刷新后重试。"));
    if (!this.modes.some(mode => mode.name === this.selection.memory)) throw new Error(t("所选运行模式不受当前 SDK 支持。"));
    const compatibility = this.compatibility[this.selection.sampleId];
    if (compatibility?.status === 'unsupported') throw new Error(t("{0} 不支持此示例：{1}。请选择其他示例或开发板。", this.selection.board, compatibility.reason));
    if (isExcludedTarget(compatibility, this.selection.memory, this.selection.buildType)) throw new Error(t("当前示例排除了 {0}/{1}，请选择其他运行模式或编译配置。", this.selection.memory, this.selection.buildType));
    // A custom variants file takes precedence over defaultVariants; fail before touching settings.
    for (const root of [this.folder.uri.fsPath, path.join(this.folder.uri.fsPath, '.vscode')]) {
      for (const name of ['cmake-variants.json', 'cmake-variants.yaml']) {
        if (await fs.stat(path.join(root, name)).catch(() => null)) throw new Error(t("检测到 {0}。此预览版使用独立的 Debug/Release 选择，请先移走该自定义 Variants 文件再应用。", path.join(root, name)));
      }
    }
    if (requireToolchain && !this.selection.toolchain) throw new Error(t("请先点击“更换”选择工具链根目录，或在 CMake Tools 中设置 GNURISCV_TOOLCHAIN_PATH。"));
    if (requireToolchain && !(await fs.stat(path.join(this.selection.toolchain, 'bin')).catch(() => null))?.isDirectory()) throw new Error(t("工具链路径无效：{0}。请重新选择包含 bin 的目录。", this.selection.toolchain));
  }

  async ensureBackup() {
    const filename = this.backupPath;
    await fs.mkdir(path.dirname(filename), { recursive: true });
    const backup = {
      version: 1, createdAt: new Date().toISOString(), workspace: this.folder.uri.toString(), scope: this.scope,
      values: configuration.snapshotSettings(this.cmake, this.scope), pluginValues: this.pluginSettingsSnapshot(),
      settingsFileText: await catalog.readText(path.join(this.folder.uri.fsPath, '.vscode', 'settings.json'))
    };
    try { await fs.writeFile(filename, JSON.stringify(backup, null, 2), { flag: 'wx' }); }
    catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const existing = JSON.parse(await fs.readFile(filename, 'utf8'));
      if (existing.version !== 1 || existing.workspace !== backup.workspace || existing.scope !== backup.scope) throw new Error(t("设置备份与当前工作区不匹配，请先检查 {0}。", filename));
      let updated = false;
      for (const key of configuration.MANAGED_SETTINGS) if (!existing.values[key]) { existing.values[key] = backup.values[key]; updated = true; }
      if (!existing.pluginValues) { existing.pluginValues = backup.pluginValues; updated = true; }
      if (updated) await fs.writeFile(filename, JSON.stringify(existing, null, 2));
    }
  }

  async apply() {
    await this.validateSelection(false);
    const plan = this.plan();
    await this.ensureBackup();
    await configuration.applyPlan(this.cmake, plan, this.target, this.scope);
    await this.debugView.syncSafely();
    this.lastApplied = JSON.stringify(plan);
    await this.persist();
    this.output.appendLine(t("应用：{0} | {1} | {2} | {3}\n构建目录：{4}", this.selectedSample.relativePath, this.selection.board, this.selection.memory, this.selection.buildType, plan.buildDirectory));
    this.message = t("已同步到 CMake Tools；原设置已备份，可从“构建目录与工具”恢复。");
    return plan;
  }

  async getCmakeProject(plan) {
    const extension = vscode.extensions.getExtension('ms-vscode.cmake-tools');
    if (!extension) throw new Error(t("请先安装 Microsoft CMake Tools（ms-vscode.cmake-tools），再执行配置或编译。"));
    const exported = await extension.activate();
    const api = exported?.getApi?.(2);
    if (!api?.getProject) throw new Error(t("当前 CMake Tools 没有提供所需的工程 API，请更新 CMake Tools。"));
    // Setting updates recreate CMake Tools projects asynchronously. Wait for the exact
    // source AND binary directory instead of relying on its currently active project.
    const expected = path.resolve(plan.buildDirectory);
    const normalize = value => process.platform === 'win32' ? path.resolve(value).toLowerCase() : path.resolve(value);
    const deadline = Date.now() + 15000;
    do {
      const project = await api.getProject(vscode.Uri.file(this.selectedSample.directory));
      if (project && !project.useCMakePresets) {
        await vscode.commands.executeCommand('cmake.setKitByName', '__unspec__', this.folder);
        if (normalize(await project.getBuildDirectory() || '') !== normalize(expected)) {
          await new Promise(resolve => setTimeout(resolve, 100));
          continue;
        }
        const result = await vscode.commands.executeCommand('cmake.setVariant', this.folder, this.selection.buildType);
        if (result !== 0) throw new Error(t("CMake Tools 未能选择所需的 Debug/Release 配置，请检查自定义 Variants。"));
        await vscode.commands.executeCommand('cmake.selectActiveFolder', [path.basename(this.folder.uri.fsPath)]);
        const activePath = await api.getActiveFolderPath();
        if (!activePath || normalize(activePath) !== normalize(this.folder.uri.fsPath)) throw new Error(t("CMake Tools 的活动工程未切换到当前 SDK，已停止配置。"));
        // setVariant publishes an event; its driver update and project recreation
        // may finish after the command returns. Wait for the actual active type.
        await new Promise(resolve => setTimeout(resolve, 100));
        const current = await api.getProject(vscode.Uri.file(this.selectedSample.directory));
        if (!current || await current.getActiveBuildType() !== plan.configureSettings.CMAKE_BUILD_TYPE || normalize(await current.getBuildDirectory() || '') !== normalize(expected)) continue;
        return current;
      }
      await new Promise(resolve => setTimeout(resolve, 100));
    } while (Date.now() < deadline);
    throw new Error(t("CMake Tools 尚未载入新的源目录和构建目录。设置已保存，请稍后重试。"));
  }

  async runBuild(build) {
    await this.validateSelection(true);
    await this.environmentSetup.requireReady();
    if (!vscode.extensions.getExtension('ms-vscode.cmake-tools')) throw new Error(t("请安装 Microsoft CMake Tools 扩展后重试。"));
    const plan = await this.apply();
    this.message = t("正在等待 CMake Tools 加载当前工程…"); this.publish();
    const project = await this.getCmakeProject(plan);
    const buildState = await assessBuild(this.sdkRoot, plan);
    if (buildState.needsClean) {
      this.message = t("{0}，正在清理构建目录并重新配置…", buildState.reason); this.publish();
      this.output.appendLine(t("{0}\n清理目录：{1}", this.message, plan.buildDirectory));
      // CMake Tools checks whether its project is busy before deleting the directory.
      // Check the target again immediately before delegating the destructive operation.
      await validateBuildDirectory(this.sdkRoot, { ...plan, buildDirectory: await project.getBuildDirectory() });
      const commands = await vscode.commands.getCommands(true);
      if (!commands.includes('cmake.fullCleanConfigure')) throw new Error(t("当前 CMake Tools 不支持完整清理后配置，请更新 CMake Tools。"));
      const result = await vscode.commands.executeCommand('cmake.fullCleanConfigure', this.folder);
      if (result !== 0) throw new Error(t("清理后配置未完成（返回值 {0}），请查看 CMake Tools 输出。", result));
    } else {
      this.message = t("正在配置，请查看 CMake Tools 输出…"); this.publish();
      await project.configure();
    }
    await verifyConfiguredBuild(this.sdkRoot, plan);
    await writeBuildState(this.sdkRoot, plan);
    this.lastConfigured = JSON.stringify(plan);
    if (build) {
      this.message = t("配置成功，正在编译…"); this.publish();
      await project.build(['all']);
    }
    this.message = build ? t("编译完成。固件位于当前构建目录的 output 文件夹。") : t("配置完成，可以开始编译。");
    this.output.appendLine(this.message);
  }

  async restoreSettings() {
    const backup = JSON.parse(await fs.readFile(this.backupPath, 'utf8').catch(error => { if (error.code === 'ENOENT') throw new Error(t("没有找到插件接管前的设置备份。")); throw error; }));
    if (backup.version !== 1 || backup.workspace !== this.folder.uri.toString() || backup.scope !== this.scope) throw new Error(t("备份与当前工作区不匹配，无法恢复。"));
    const currentValues = configuration.snapshotSettings(this.cmake, this.scope);
    for (const key of configuration.MANAGED_SETTINGS) backup.values[key] ||= currentValues[key];
    await configuration.restoreSnapshot(this.cmake, backup.values, this.target);
    if (backup.pluginValues) {
      const settings = vscode.workspace.getConfiguration('hpmExplorer', this.folder.uri);
      for (const key of environmentTools.PLUGIN_KEYS) { const entry = backup.pluginValues[key]; if (entry) await settings.update(key, entry.exists ? entry.value : undefined, this.target); }
    }
    await this.environmentSetup.clearPreferences();
    // Keep a reviewable historical copy, then let the next application take a fresh snapshot.
    await fs.rename(this.backupPath, `${this.backupPath}.${Date.now()}.restored`);
    this.lastApplied = '';
    this.selection.toolchain = this.cmake.get('configureEnvironment', {})?.GNURISCV_TOOLCHAIN_PATH || this.cmake.get('environment', {})?.GNURISCV_TOOLCHAIN_PATH || process.env.GNURISCV_TOOLCHAIN_PATH || '';
    await this.persist();
    await this.initialize(this.folder);
    this.message = t("已恢复接管前的 CMake 设置，备份保留为 .restored 文件。");
  }

  async pickSdkRoot() {
    const selected = await vscode.window.showOpenDialog({
      canSelectFiles: false, canSelectFolders: true, canSelectMany: false,
      title: t("选择 HPM SDK 根目录"), openLabel: t("选择 SDK 根目录"),
      defaultUri: this.folder ? vscode.Uri.file(this.folder.uri.fsPath) : undefined
    });
    if (!selected?.length) return '';
    const root = selected[0].fsPath;
    if (!await project.isSdkRoot(root)) throw new Error(t("请选择包含 cmake/application.cmake 的 SDK 根目录。"));
    return root;
  }

  async resolveSdkForProject() {
    if (this.sdkRoot && await project.isSdkRoot(this.sdkRoot)) return this.sdkRoot;
    const draft = await this.getEnvironmentDraft(false, false).catch(() => null);
    const candidate = draft?.values?.HPM_SDK_BASE || '';
    if (candidate && await project.isSdkRoot(candidate)) return path.resolve(candidate);
    return this.pickSdkRoot();
  }

  async activateCmakeToolsProject() {
    const extension = vscode.extensions.getExtension('ms-vscode.cmake-tools');
    if (!extension) return false;
    try {
      await extension.activate();
      if (!extension.isActive) return false;
      await vscode.commands.executeCommand('cmake.setKitByName', '__unspec__', this.folder);
      await vscode.commands.executeCommand('cmake.statusbar.update');
      return true;
    } catch (error) {
      this.output.appendLine(t("CMake Tools 工程初始化失败：{0}", error.message || String(error)));
      return false;
    }
  }

  async createProject(payload = {}) {
    const folder = this.folder || vscode.workspace.workspaceFolders?.[0];
    if (!folder) throw new Error(t("请先在 VS Code 中打开一个工作区文件夹，再新建 HPM SDK 工程。"));
    const root = folder.uri.fsPath;
    const templateChoice = payload.template ? { template: payload.template } : await vscode.window.showQuickPick([
      { label: t("最小例程（使用 SDK 板卡）"), description: t("生成可直接配置和编译的工程骨架"), template: 'minimal' },
      { label: t("自定义板卡例程（复制 SDK 板卡到工程）"), description: t("包含独立的 boards/<板卡名> 目录和本地 OpenOCD 配置"), template: 'custom-board' }
    ], { title: t("HPM SDK · 新建工程"), placeHolder: t("选择工程模板") });
    if (!templateChoice) return;
    const template = templateChoice.template;
    const rootEntries = await fs.readdir(root, { withFileTypes: true }).catch(() => []);
    const ignored = new Set(['.vscode', '.git', '.gitignore', '.DS_Store', 'Thumbs.db']);
    const canUseRoot = this.workspaceKind !== 'sdk' && !rootEntries.some(entry => !ignored.has(entry.name));
    const fallbackName = String(path.basename(root) || '').replace(/[^A-Za-z0-9_-]+/g, '_').replace(/^[^A-Za-z_]+/, '') || 'hpm_app';
    const defaultName = projectCreator.validateProjectName(fallbackName) ? 'hpm_app' : fallbackName;
    const name = payload.name || await vscode.window.showInputBox({
      title: t("HPM SDK · 新建工程"),
      prompt: canUseRoot ? t("将在当前工作区根目录创建工程：{0}", root) : t("请输入新工程名称"),
      value: defaultName,
      validateInput: value => projectCreator.validateProjectName(value)
    });
    if (!name) return;
    const nameError = projectCreator.validateProjectName(name);
    if (nameError) throw new Error(nameError);
    let target = root;
    if (!canUseRoot) {
      const parentPick = await vscode.window.showOpenDialog({
        canSelectFiles: false, canSelectFolders: true, canSelectMany: false,
        title: t("选择新工程的父目录（将在其中创建 {0} 文件夹）", name),
        openLabel: t("选择此目录"), defaultUri: folder.uri
      });
      if (!parentPick?.length) return;
      target = path.join(parentPick[0].fsPath, name);
      if (await project.isDirectory(target)) throw new Error(t("目标目录已存在，请选择其他目录或修改工程名称。"));
    }
    const sdkRoot = await this.resolveSdkForProject();
    if (!sdkRoot) { this.message = t("已取消新建工程：需要选择 HPM SDK 根目录。"); this.publish(); return; }
    let customBoard = null;
    if (template === 'custom-board') {
      let boards = this.boards;
      if (!boards.some(board => !board.searchPath)) boards = (await catalog.scanBoards(sdkRoot, [])).boards;
      const sdkBoards = boards.filter(board => !board.searchPath);
      const sourceOptions = sdkBoards.length ? sdkBoards : boards;
      if (!sourceOptions.length) throw new Error(t("所选的 HPM SDK 中没有可用开发板。"));
      const sourceChoice = await vscode.window.showQuickPick(sourceOptions.map(board => ({
        label: board.name, description: board.soc || '', board
      })), { title: t("选择要复制的 SDK 开发板"), placeHolder: t("将复制该板卡的源码和 YAML 到工程 boards 目录") });
      if (!sourceChoice) return;
      const sourceBoard = sourceChoice.board;
      const defaultBoardName = `${String(sourceBoard.name).replace(/[^A-Za-z0-9._-]/g, '_')}_custom`;
      const customName = await vscode.window.showInputBox({
        title: t("自定义板卡名称"), prompt: t("板卡目录、YAML 和 OpenOCD 配置将使用该名称"),
        value: defaultBoardName, validateInput: value => projectCreator.validateBoardName(value)
      });
      if (!customName) return;
      const boardError = projectCreator.validateBoardName(customName);
      if (boardError) throw new Error(boardError);
      customBoard = { name: customName, sourceBoard };
    }
    const workspaceTarget = path.resolve(target) === path.resolve(root);
    const summary = t("将在以下位置创建工程：\n{0}\n模板：{1}\nSDK：{2}", target, template === 'custom-board' ? t("自定义板卡例程（{0}）", customBoard.name) : t("最小例程"), sdkRoot);
    const confirmed = await vscode.window.showInformationMessage(summary, { modal: true }, t("创建"));
    if (confirmed !== t("创建")) return;
    const created = await projectCreator.createProject({
      targetDirectory: target, name, allowExisting: workspaceTarget,
      template, sdkRoot, customBoard, writeSettings: !workspaceTarget
    });
    const relative = path.relative(root, target);
    const insideWorkspace = !relative || (!relative.startsWith('..') && !path.isAbsolute(relative));
    if (insideWorkspace) {
      const settings = vscode.workspace.getConfiguration('hpmExplorer', folder.uri);
      await settings.update('sdkPath', project.slash(sdkRoot), this.target);
      await this.initialize(folder);
      const app = this.samples.find(sample => path.resolve(sample.directory) === path.resolve(target));
      if (app) {
        await this.chooseSample(app.id);
        if (customBoard && this.boards.some(board => board.name === customBoard.name)) {
          this.selection.board = customBoard.name;
          await this.debugView.syncSafely();
          await this.refreshCompatibility();
        }
        await this.apply().catch(error => {
          this.output.appendLine(t("初始配置同步失败：{0}", error.message || String(error)));
        });
        this.message = customBoard
          ? t("工程已创建并已选择自定义板卡 {0}。", customBoard.name)
          : t("工程已创建并已同步配置。点击状态栏“生成”或侧栏“配置并编译”开始构建。");
        await this.persist();
        this.publish();
      }
      await this.activateCmakeToolsProject();
      await vscode.window.showTextDocument(vscode.Uri.file(path.join(target, 'src', 'main.c')), { preview: false }).catch(() => {});
      void vscode.window.showInformationMessage(t("已创建 HPM SDK 工程：{0}", created.directory), t("配置并编译")).then(action => {
        if (action === t("配置并编译")) void this.execute('build');
      });
    } else {
      const action = await vscode.window.showInformationMessage(t("已创建 HPM SDK 工程：{0}", created.directory), t("打开工程"));
      if (action === t("打开工程")) await vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(created.directory), { forceNewWindow: true });
    }
    return created;
  }

  async ensureConfiguredForLocalization(plan) {
    await this.environmentSetup.requireReady();
    const configured = plan && configuration.matchesPlan(plan, this.cmakeValues()) && JSON.stringify(plan) === this.lastConfigured;
    if (!configured) await this.runBuild(false);
  }

  async localizationInvocation() {
    await this.environmentSetup.requireReady();
    const values = this.environmentSetup?.state?.values || {};
    let cmakePath = values.CMAKE || this.cmake.get('cmakePath') || 'cmake';
    if (!path.isAbsolute(cmakePath)) {
      const resolved = await environmentTools.resolveExecutable(cmakePath, ['cmake'], { workspaceRoot: this.folder.uri.fsPath, environment: this.environmentSetup.variables });
      if (resolved) cmakePath = resolved;
    }
    const environment = { ...this.environmentSetup.variables };
    const pathKey = Object.keys(environment).find(key => key.toUpperCase() === 'PATH') || 'PATH';
    const directories = [
      path.isAbsolute(cmakePath) ? path.dirname(cmakePath) : '',
      values.NINJA ? path.dirname(values.NINJA) : '',
      values.PYTHON3 ? path.dirname(values.PYTHON3) : '',
      values.GNURISCV_TOOLCHAIN_PATH ? path.join(values.GNURISCV_TOOLCHAIN_PATH, 'bin') : '',
      values.OPENOCD ? path.dirname(values.OPENOCD) : ''
    ].filter(Boolean);
    const pieces = String(environment[pathKey] || process.env.PATH || '').split(path.delimiter).filter(Boolean);
    for (const directory of directories.reverse()) if (!pieces.includes(directory)) pieces.unshift(directory);
    environment[pathKey] = pieces.join(path.delimiter);
    return { cmakePath, environment };
  }

  async localizeProject() {
    await this.environmentSetup.requireReady();
    await this.validateSelection(true);
    if (this.workspaceKind !== 'project') throw new Error(t("只有外部工程工作区支持生成自包含工程。"));
    const info = await project.inspectProject(this.selectedSample.directory);
    if (info?.localized) throw new Error(t("当前工程已经本地化；请先恢复外部 SDK 引用。"));
    const plan = this.plan();
    if (!plan) throw new Error(t("请先选择开发板并配置工程。"));
    const confirmed = await vscode.window.showWarningMessage(t("将在工程目录生成 hpm_sdk_localized_for_{0} 并修改 CMakeLists.txt（会保留备份），是否继续？", this.selection.board), { modal: true }, t("继续"));
    if (confirmed !== t("继续")) return;
    await this.ensureConfiguredForLocalization(plan);
    const { cmakePath, environment } = await this.localizationInvocation();
    this.message = t("正在生成本地化 SDK（{0}）…", this.selection.board); this.publish();
    const result = await project.runLocalization({ cmakePath, buildDirectory: plan.buildDirectory, projectRoot: this.selectedSample.directory, environment, target: 'localize_sdk' });
    if (result?.output) this.output.appendLine(result.output);
    await this.initialize(this.folder);
    this.message = t("已生成自包含 SDK，工程已切换到本地化依赖。");
    this.output.appendLine(this.message);
    this.publish();
    return { localized: true, directory: (await project.inspectProject(this.selectedSample.directory))?.localizedDirectory || '' };
  }

  async unlocalizeProject() {
    await this.environmentSetup.requireReady();
    await this.validateSelection(true);
    if (this.workspaceKind !== 'project') throw new Error(t("只有外部工程工作区支持恢复外部 SDK 引用。"));
    const info = await project.inspectProject(this.selectedSample.directory);
    if (!info?.localized) throw new Error(t("当前工程未本地化，无需恢复。"));
    const plan = this.plan();
    if (!plan) throw new Error(t("请先选择开发板并配置工程。"));
    const confirmed = await vscode.window.showWarningMessage(t("将还原工程 CMakeLists.txt 并恢复对外部 HPM SDK 的引用，是否继续？"), { modal: true }, t("继续"));
    if (confirmed !== t("继续")) return;
    await this.ensureConfiguredForLocalization(plan);
    const { cmakePath, environment } = await this.localizationInvocation();
    this.message = t("正在恢复外部 SDK 引用…"); this.publish();
    const result = await project.runLocalization({ cmakePath, buildDirectory: plan.buildDirectory, projectRoot: this.selectedSample.directory, environment, target: 'unlocalize_sdk' });
    if (result?.output) this.output.appendLine(result.output);
    await this.initialize(this.folder);
    this.message = t("已恢复对外部 HPM SDK 的引用。");
    this.output.appendLine(this.message);
    this.publish();
    return { localized: false };
  }

  async execute(command, payload = {}) {
    if (command === 'selectLanguage') return this.selectLanguage(payload.value);
    await this.ready;
    if (this.busy) { if (command === 'open') this.open(); return; }
    if (command === 'open') { this.open(); return; }
    if (command === 'environment') { this.openEnvironment(); return; }
    if (command === 'debugConfiguration' && this.folder) { this.debugView.open(); return; }
    const commands = {
      debugModel: () => this.debugView.model(), saveDebug: () => this.debugView.save(payload), selectDebugProbe: () => this.debugView.pickProbe(payload.id || payload.value),
      refresh: () => this.folder ? this.refresh() : this.initialize(), selectSample: () => this.pickSample(payload.id), selectBoard: () => this.pickBoard(payload.value),
      selectWorkspace: () => this.pickWorkspace(), selectToolchain: () => this.pickToolchain(), selectCompiler: () => this.pickCompiler(payload.value),
      selectMemory: async () => { this.ensureMutableSelection('memory'); const choice = payload.value ? { label: payload.value } : await vscode.window.showQuickPick(this.modes.map(mode => ({ label: mode.name, description: mode.description })), { title: t("HPM SDK · 选择运行模式") }); if (choice) { await this.chooseValue('memory', choice.label, this.modes.map(mode => mode.name)); await this.syncSelection(); } },
      selectBuildType: async () => { const choice = payload.value || await vscode.window.showQuickPick(['Debug', 'Release'], { title: t("HPM SDK · 选择编译配置") }); if (choice) { await this.chooseValue('buildType', choice, ['Debug', 'Release']); await this.syncSelection(); } },
      chooseSample: () => this.chooseSample(payload.id), chooseMemory: () => this.chooseValue('memory', payload.value, this.modes.map(mode => mode.name)),
      chooseBuildType: () => this.chooseValue('buildType', payload.value, ['Debug', 'Release']),
      chooseBoard: () => this.chooseValue('board', payload.value, this.boards.map(board => board.name)),
      createProject: () => this.createProject(payload),
      localizeProject: () => this.localizeProject(),
      unlocalizeProject: () => this.unlocalizeProject(),
      toggleFavorite: async () => { if (!this.samples.some(sample => sample.id === payload.id)) return; this.saved.favorites = this.saved.favorites.includes(payload.id) ? this.saved.favorites.filter(id => id !== payload.id) : [...this.saved.favorites, payload.id]; await this.persist(); },
      detectEnvironment: () => this.environmentSetup.detect(payload), saveEnvironment: () => this.environmentSetup.saveUser(payload.values, payload.changedFields, { strictVariant: !!payload.strictVariant }), apply: () => this.apply(), configure: () => this.runBuild(false), build: () => this.runBuild(true), restoreSettings: () => this.restoreSettings(),
      setFromExplorer: () => this.setFromExplorer(payload.uri),
      revealSample: async () => { if (this.selectedSample) await vscode.commands.executeCommand('revealInExplorer', vscode.Uri.file(this.selectedSample.directory)); },
      openReadme: async () => { if (!this.selectedSample?.readme) throw new Error(t("当前示例没有 README 文件。")); await vscode.window.showTextDocument(vscode.Uri.file(this.selectedSample.readme), { preview: true }); }
    };
    if (!Object.hasOwn(commands, command)) return;
    if (!this.folder && !['selectWorkspace', 'refresh', 'saveEnvironment', 'detectEnvironment', 'createProject'].includes(command)) throw new Error(t("请先打开 HPM SDK 根目录。"));
    this.busy = true; this.error = false; this.publish();
    try {
      return await commands[command]();
    } catch (error) {
      this.error = true;
      this.message = error.message || String(error);
      this.output.appendLine(t("错误：{0}", this.message));
      void vscode.window.showErrorMessage(`HPM SDK：${this.message}`);
      throw error;
    } finally { this.busy = false; this.publish(); }
  }
}

function activate(context) {
  const explorer = new Explorer(context);
  const provider = { resolveWebviewView: view => explorer.attach(view) };
  context.subscriptions.push(vscode.window.registerWebviewViewProvider('hpmExplorer.sidebar', provider));
  for (const command of ['selectLanguage', 'environment', 'open', 'refresh', 'selectSample', 'selectBoard', 'selectMemory', 'selectBuildType', 'selectWorkspace', 'selectToolchain', 'selectCompiler', 'apply', 'configure', 'build', 'openReadme', 'revealSample', 'setFromExplorer', 'restoreSettings', 'debugConfiguration', 'selectDebugProbe', 'createProject', 'localizeProject', 'unlocalizeProject']) {
    context.subscriptions.push(vscode.commands.registerCommand(PREFIX + command, argument => {
      const payload = typeof argument === 'string' ? command === 'selectSample' ? { id: argument } : { value: argument } : { uri: argument };
      return explorer.execute(command, payload);
    }));
  }
  let publishTimer;
  context.subscriptions.push({ dispose() { clearTimeout(publishTimer); } });
  context.subscriptions.push(vscode.workspace.onDidChangeConfiguration(event => {
    if (event.affectsConfiguration('hpmExplorer.language')) explorer.refreshLanguage();
    if (event.affectsConfiguration('cmake', explorer.folder?.uri) || event.affectsConfiguration('launch', explorer.folder?.uri)) {
      clearTimeout(publishTimer);
      publishTimer = setTimeout(() => explorer.publish(), 80);
    }
  }));
  context.subscriptions.push(vscode.debug.registerDebugConfigurationProvider('cortex-debug', { resolveDebugConfiguration: (folder, config) => explorer.debugView.resolve(folder, config) }));
  const registration = explorer.environmentRegistration();
  explorer.output.appendLine(t("HPM SDK Explorer {0} · 配置注册：{1}", context.extension.packageJSON.version, registration.reloadRequired ? t("需重新加载窗口") : t("正常")));
  // Export a small observable surface for extension-host smoke tests and local diagnostics.
  return { ready: explorer.ready, getState: () => explorer.snapshot(), getStatus: () => explorer.status.snapshot(), execute: (command, payload) => explorer.execute(command, payload) };
}

module.exports = { activate };
