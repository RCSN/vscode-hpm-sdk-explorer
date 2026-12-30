'use strict';

const { t } = require('./i18n');

const fs = require('node:fs/promises');
const path = require('node:path');
const { discoverEnvironment } = require('./environment-detection');
const { FIELDS, TOOL_NAMES, createEnvironmentPlan, compilerName, mergeEnvironment } = require('./environment');
const { matchesPlan, expandPath } = require('./configuration');
const extensions = require('./extensions');

const normalized = value => process.platform === 'win32' ? path.resolve(value || '.').toLowerCase() : path.resolve(value || '.');
const TOOL_FIELDS = ['GNURISCV_TOOLCHAIN_PATH', ...Object.keys(TOOL_NAMES)];
const sameField = (key, a, b) => key === 'HPM_SDK_TOOLCHAIN_VARIANT' ? a === b : normalized(a) === normalized(b);
const sameValues = (a, b) => FIELDS.every(key => key === 'HPM_SDK_TOOLCHAIN_VARIANT' ? a[key] === b[key] : normalized(a[key]) === normalized(b[key]));

class EnvironmentSetup {
  constructor(explorer, context, vscode, { discover = discoverEnvironment } = {}) {
    this.discover = discover;
    this.explorer = explorer; this.context = context; this.vscode = vscode;
    this.state = { status: 'checking', errors: {}, values: {}, packages: [] };
  }
  get folder() { return this.explorer.folder || this.vscode.workspace.workspaceFolders?.[0]; }
  get isSdkWorkspace() {
    if (typeof this.explorer.isSdkWorkspace === 'boolean') return this.explorer.isSdkWorkspace;
    if (typeof this.explorer.workspaceKind === 'string' && this.explorer.workspaceKind) return this.explorer.workspaceKind === 'sdk';
    if (typeof this.explorer.folderIsSdk === 'boolean') return this.explorer.folderIsSdk;
    return true;
  }
  get nonSdkWorkspace() { return !this.isSdkWorkspace; }
  readySignature(values) {
    return FIELDS.map(key => `${key}=${key === 'HPM_SDK_TOOLCHAIN_VARIANT' ? values?.[key] || '' : normalized(values?.[key] || '')}`).join('\n');
  }
  get packageKey() { return `environmentPackage:${this.folder?.uri.toString()}`; }
  get preferencesKey() { return `environmentPreferences:${this.folder?.uri.toString()}`; }
  preferences() { return this.context.workspaceState.get(this.preferencesKey, { policy: 0, manual: {} }); }
  explicitValues() {
    const cmake = this.vscode.workspace.getConfiguration('cmake', this.folder?.uri);
    const plugin = this.vscode.workspace.getConfiguration('hpmExplorer', this.folder?.uri);
    const variables = mergeEnvironment(cmake.get('environment', {}), cmake.get('configureEnvironment', {}));
    const settings = cmake.get('configureSettings', {});
    const pathEntry = cmake.inspect('cmakePath');
    const hasPath = [pathEntry?.globalValue, pathEntry?.workspaceValue, pathEntry?.workspaceFolderValue].some(value => value !== undefined);
    return {
      HPM_SDK_BASE: plugin.get('sdkPath', '') || undefined, GNURISCV_TOOLCHAIN_PATH: variables.GNURISCV_TOOLCHAIN_PATH,
      HPM_SDK_TOOLCHAIN_VARIANT: variables.HPM_SDK_TOOLCHAIN_VARIANT, CMAKE: hasPath ? cmake.get('cmakePath') : undefined,
      NINJA: settings.CMAKE_MAKE_PROGRAM || variables.NINJA,
      PYTHON3: plugin.get('pythonPath', '') || settings.python_exec || settings.PYTHON_EXECUTABLE || variables.PYTHON3,
      OPENOCD: plugin.get('openocdPath', '') || variables.OPENOCD
    };
  }
  userOverrides(initial, preferences, input, changedFields) {
    const manual = { ...(preferences.manual || {}) };
    const explicit = this.explicitValues();
    for (const key of Object.keys(manual)) if (explicit[key] === undefined) delete manual[key];
    // Compare against what this extension last saved, so external settings edits
    // count as user choices while unchanged legacy/autofilled values do not.
    if (preferences.values) for (const key of FIELDS) {
      if (explicit[key] === undefined) continue;
      const value = expandPath(String(explicit[key]), this.folder.uri.fsPath, this.variables);
      if (!sameField(key, value, preferences.values[key])) {
        manual[key] = key === 'GNURISCV_TOOLCHAIN_PATH' ? value : initial[key];
        if (key === 'GNURISCV_TOOLCHAIN_PATH') manual.HPM_SDK_TOOLCHAIN_VARIANT = initial.HPM_SDK_TOOLCHAIN_VARIANT;
      }
    }
    for (const key of changedFields) if (FIELDS.includes(key)) {
      manual[key] = String(input?.[key] ?? initial[key] ?? '');
      if (key === 'GNURISCV_TOOLCHAIN_PATH') manual.HPM_SDK_TOOLCHAIN_VARIANT = String(input?.HPM_SDK_TOOLCHAIN_VARIANT ?? initial.HPM_SDK_TOOLCHAIN_VARIANT ?? 'gcc');
    }
    return manual;
  }
  async saveUser(values, changedFields = FIELDS, options = {}) {
    const result = await this.detect({ ...options, values, changedFields, notify: false });
    if (result?.valid) await this.context.workspaceState.update('environmentReadyNotice', this.readySignature(result.values));
    return result;
  }
  async clearPreferences() {
    await this.context.workspaceState.update(this.preferencesKey, undefined);
    await this.context.workspaceState.update(this.packageKey, undefined);
  }
  get variables() {
    const cmake = this.vscode.workspace.getConfiguration('cmake', this.folder?.uri);
    const variables = mergeEnvironment(process.env, cmake.get('environment', {}), cmake.get('configureEnvironment', {}));
    for (const key of Object.keys(variables)) if (typeof variables[key] === 'string') variables[key] = expandPath(variables[key], this.folder?.uri.fsPath || process.cwd(), process.env);
    return variables;
  }
  async fingerprint(values) {
    const files = [path.join(values.HPM_SDK_BASE || '', 'cmake/application.cmake'), path.join(values.GNURISCV_TOOLCHAIN_PATH || '', 'bin', compilerName(values.HPM_SDK_TOOLCHAIN_VARIANT, this.explorer.targetTriplet()) + (process.platform === 'win32' ? '.exe' : '')), ...Object.keys(TOOL_NAMES).map(key => values[key])];
    return JSON.stringify(await Promise.all(files.map(async file => { const stat = file && await fs.stat(file).catch(() => null); return stat?.isFile() ? [normalized(file), stat.size, stat.mtimeMs] : null; })));
  }
  async startup() {
    if (!this.folder) { this.state = { ...this.state, status: 'unconfigured' }; return; }
    return this.detect({ startup: true });
  }
  async notifyReady(result) {
    const signature = this.readySignature(result.values);
    if (this.context.workspaceState.get('environmentReadyNotice') === signature) return;
    await this.context.workspaceState.update('environmentReadyNotice', signature);
    void this.vscode.window.showInformationMessage(
      t("已自动检测并配置 HPM SDK 环境：{0}。当前工作区不是 HPM SDK 工作区，可点击“打开环境配置”查看或修改，修改后会自动保存。", result.values?.HPM_SDK_BASE || ''),
      t("打开环境配置")
    ).then(action => {
      if (action === t("打开环境配置")) this.explorer.openEnvironment();
    });
  }
  async report(result, notify = true, { startup = false } = {}) {
    const status = result.valid ? 'ready' : 'missing';
    this.state = { ...this.state, ...result, status };
    if (result.valid) {
      this.validFingerprint = await this.fingerprint(result.values);
      await this.context.workspaceState.update('environmentWarning', undefined);
      if (startup && this.nonSdkWorkspace) await this.notifyReady(result);
    } else {
      await this.context.workspaceState.update('environmentReadyNotice', undefined);
    }
    this.explorer.publish();
    if (!result.valid && notify) {
      const description = Object.entries(result.errors || {}).map(([key, message]) => key.startsWith('_') ? message : `${key}：${message}`).join('\n');
      if (this.context.workspaceState.get('environmentWarning') !== description) {
        await this.context.workspaceState.update('environmentWarning', description);
        const message = this.nonSdkWorkspace
          ? t("当前工作区不是 HPM SDK 工作区，HPM SDK 环境未就绪：{0}", description)
          : t("HPM SDK 环境未就绪：{0}", description);
        void this.vscode.window.showWarningMessage(message, t("打开环境配置")).then(action => {
          if (action === t("打开环境配置")) this.explorer.openEnvironment();
        });
      }
    }
    return result;
  }
  async detect(options = {}) {
    if (this.pending) return this.pending;
    this.pending = this.detectOnce(options).finally(() => { this.pending = undefined; });
    return this.pending;
  }
  // Dependencies are fetched from the extension gallery once per session; a
  // failed attempt never blocks saving a valid SDK environment.
  async ensureDependencies() {
    if (!this.attemptedExtensions) this.attemptedExtensions = new Set();
    for (const item of extensions.missing(this.vscode).filter(entry => entry.required)) {
      if (this.attemptedExtensions.has(item.id) || !this.vscode.commands?.executeCommand) continue;
      this.attemptedExtensions.add(item.id);
      try {
        await extensions.install(this.vscode, item.id);
        this.explorer.output.appendLine(t("已自动安装依赖插件：{0}", item.label));
      } catch (error) {
        this.explorer.output.appendLine(t("自动安装依赖插件 {0} 失败：{1}", item.label, error.message || String(error)));
      }
    }
  }
  async detectOnce({ values: input, changedFields = [], packageRoot = '', notify = true, scan = false, strictVariant = false, startup = false } = {}) {
    this.state = { ...this.state, status: 'checking' }; this.explorer.publish();
    try {
      if (!this.folder) return await this.report({ valid: false, values: {}, errors: { _global: t("请先打开一个工作区文件夹。") } }, notify, { startup });
      const initial = await this.explorer.getEnvironmentDraft(false, false);
      const preferences = this.preferences();
      let manual = this.userOverrides(initial.values, preferences, input, changedFields);
      // Explicit package selection resets tool overrides, but always retains the
      // user's independently maintained SDK directory.
      if (packageRoot) manual = Object.hasOwn(manual, 'HPM_SDK_BASE') ? { HPM_SDK_BASE: manual.HPM_SDK_BASE } : {};
      const strict = !!strictVariant && !packageRoot;
      const fallback = { ...initial.values, ...(input || {}), ...manual };
      const registration = this.explorer.environmentRegistration();
      if (registration.reloadRequired) return await this.report({ valid: false, values: fallback, errors: { _global: registration.message }, ...registration }, notify, { startup });
      const plugin = this.vscode.workspace.getConfiguration('hpmExplorer', this.folder.uri);
      const variables = this.variables;
      const pinned = Object.fromEntries(Object.keys(manual).map(key => [key, true]));
      let checked = await this.explorer.validateEnvironment(fallback, { strictVariant: strict });
      const autoSelected = !!checked.toolchain?.autoSelected;
      if (autoSelected && checked.values?.GNURISCV_TOOLCHAIN_PATH && !pinned.GNURISCV_TOOLCHAIN_PATH) {
        manual.GNURISCV_TOOLCHAIN_PATH = checked.values.GNURISCV_TOOLCHAIN_PATH;
        pinned.GNURISCV_TOOLCHAIN_PATH = true;
      }
      let found = { values: checked.values, errors: {}, packages: preferences.packages || [], packageRoot: preferences.packageRoot || '', sources: preferences.sources || {} };
      const allToolsManual = TOOL_FIELDS.every(key => pinned[key]);
      const changedAutomatic = preferences.values && FIELDS.some(key => key !== 'HPM_SDK_BASE' && !pinned[key] && !sameField(key, checked.values[key], preferences.values[key]));
      const invalidAutomatic = Object.keys(checked.errors).some(key => !pinned[key]);
      const hasFallback = Object.entries(preferences.sources || {}).some(([key, source]) => !pinned[key] && source === 'fallback');
      if (scan || packageRoot || (!allToolsManual && (!preferences.policy || changedAutomatic || invalidAutomatic || hasFallback))) {
        found = await this.discover({ fallback: checked.values, pinned, workspaceRoot: this.folder.uri.fsPath, environment: variables,
          triplet: this.explorer.targetTriplet(), hints: [this.context.workspaceState.get(this.packageKey, ''), ...(this.context.globalState.get('environmentPackages', []))].filter(Boolean),
          packageRoot: packageRoot || preferences.packageRoot || this.context.workspaceState.get(this.packageKey, ''), preferPackage: !!packageRoot, strictVariant: strict });
        if (allToolsManual && checked.valid && !packageRoot && /^检测到多个 SDK 环境包/.test(found.errors._global || '')) delete found.errors._global;
        if (packageRoot && found.packageRoot && normalized(packageRoot) === normalized(found.packageRoot)) {
          // Remember the user's package selection even if a missing item still
          // needs correction; no CMake settings are saved before validation.
          await this.context.workspaceState.update(this.preferencesKey, { ...preferences, policy: 0, manual, packageRoot: found.packageRoot, packages: found.packages });
          await this.context.workspaceState.update(this.packageKey, found.packageRoot);
        }
        checked = await this.explorer.validateEnvironment(found.values, { strictVariant: strict });
        if (autoSelected && checked.toolchain && !checked.toolchain.autoSelected) checked.toolchain = { ...checked.toolchain, autoSelected: true };
        checked.errors = { ...checked.errors, ...found.errors };
        checked.valid = !Object.keys(checked.errors).length;
        await this.context.globalState.update('environmentPackages', found.packages);
      }
      const sources = { ...found.sources, HPM_SDK_BASE: 'workspace', HPM_SDK_TOOLCHAIN_VARIANT: 'toolchain' };
      for (const key of Object.keys(manual)) sources[key] = 'manual';
      checked = { ...checked, packages: found.packages, packageRoot: found.packageRoot, sources, toolchainCandidates: found.toolchainCandidates || [], searchLimited: found.searchLimited };
      await this.ensureDependencies();
      if (!this.vscode.extensions.getExtension('ms-vscode.cmake-tools')) {
        checked.errors._extension = t("尚未安装 CMake Tools，自动安装未成功。请打开环境配置并点击“安装依赖插件”。"); checked.valid = false;
      }
      if (!checked.valid) return await this.report(checked, notify, { startup });
      const projectRoot = typeof this.explorer.environmentProjectRoot === 'function' ? this.explorer.environmentProjectRoot() : '';
      const plan = createEnvironmentPlan(checked.values, this.explorer.cmakeValues(), { projectRoot });
      const alreadySaved = !!this.explorer.folder && matchesPlan(plan, this.explorer.cmakeValues()) &&
        normalized(plugin.get('sdkPath', '')) === normalized(checked.values.HPM_SDK_BASE) &&
        normalized(plugin.get('pythonPath', '')) === normalized(checked.values.PYTHON3) &&
        normalized(plugin.get('openocdPath', '')) === normalized(checked.values.OPENOCD);
      if (!alreadySaved) {
        const saved = await this.explorer.saveEnvironment(checked.values, { validation: checked });
        if (!saved.valid) return await this.report({ ...checked, ...saved }, notify, { startup });
      }
      if (found.packageRoot) await this.context.workspaceState.update(this.packageKey, found.packageRoot);
      await this.context.workspaceState.update(this.preferencesKey, {
        policy: 1, manual: Object.fromEntries(Object.keys(manual).map(key => [key, checked.values[key]])),
        values: checked.values, packages: found.packages, packageRoot: found.packageRoot, sources
      });
      const result = { ...checked, saved: true, message: alreadySaved ? t("SDK 环境已就绪。") : t("SDK 环境已自动检测并保存。") };
      this.explorer.output.appendLine(result.message);
      return await this.report(result, false, { startup });
    } catch (error) {
      return await this.report({ valid: false, values: this.state.values || {}, errors: { _global: t("环境自动配置未完成：{0}", error.message) } }, notify, { startup });
    }
  }
  async requireReady() {
    const draft = await this.explorer.getEnvironmentDraft(false, false);
    const preferences = this.preferences();
    const effective = { ...draft.values, ...this.userOverrides(draft.values, preferences, undefined, []) };
    if (preferences.policy && this.state.status === 'ready' && sameValues(effective, this.state.values) && await this.fingerprint(this.state.values) === this.validFingerprint) return;
    const result = await this.detect();
    if (!result.valid) throw new Error(t("SDK 环境未就绪，请点击状态栏“HPM_SDK环境配置”补齐标红项目。"));
  }
}

module.exports = { EnvironmentSetup };
