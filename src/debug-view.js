'use strict';

const { t, localizeResult } = require('./i18n');

const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { renderHtml } = require('./webview');
const { patchLaunch } = require('./launch-file');
const { pickPath } = require('./path-picker');
const { readText } = require('./catalog');
const { expandPath, getDefinitions } = require('./configuration');
const { valuesFromConfig, updateConfig, validateValues, debugCatalog, pathValue } = require('./debug-configuration');
const { PROBES, debugName, MANAGED_GROUP, ALIAS_GROUP, managed, owned, boardProbeId, probeId, automaticConfig } = require('./debug-probes');

class DebugView {
  constructor(explorer, context, vscode) {
    this.explorer = explorer; this.context = context; this.vscode = vscode; this.busy = false;
    this.currentError = ''; this.catalogCache = undefined;
  }
  get folder() { return this.explorer.folder; }
  get key() { return `${this.explorer.storageKey}:debug`; }
  get settingsKey() { return `${this.key}:interfaces`; }
  get launch() { return this.vscode.workspace.getConfiguration('launch', this.folder?.uri); }
  configs() { return this.launch.get('configurations', []); }
  settings() {
    const stored = this.context.workspaceState.get(this.settingsKey, {}) || {};
    // A legacy probeId alone does not prove that the user pinned an interface.
    // Only the explicit selection marker overrides the selected board's YAML.
    const probeSelection = stored.probeSelection === 'user' ? 'user' : 'board';
    const fallback = boardProbeId(this.explorer.selectedBoard);
    const settings = { templates: {}, followByProbe: {}, customFiles: {}, ...stored, probeSelection,
      probeId: probeSelection === 'user' ? stored.probeId : fallback };
    if (!this.probes().some(probe => probe.id === settings.probeId)) settings.probeId = fallback;
    return settings;
  }
  selected() { return this.configs().find(managed); }
  probes() {
    const stored = this.context.workspaceState.get(this.settingsKey, {}) || {};
    const probes = [...PROBES];
    for (const board of this.explorer.boards) {
      const id = boardProbeId(board);
      if (id.startsWith('sdk:') && !probes.some(probe => probe.id === id)) probes.push({id,label:board.openocdProbe,servertype:'openocd',file:`${board.openocdProbe}.cfg`});
    }
    for (const config of this.configs().filter(config => config.type === 'cortex-debug' && !owned(config))) probes.push({id:`custom:${config.name}`,label:config.name,servertype:config.servertype,custom:true});
    for (const [id,config] of Object.entries(stored.templates || {})) if(id.startsWith('custom:') && !probes.some(probe=>probe.id===id)) probes.push({id,label:id.slice(7),servertype:config.servertype,custom:true});
    return probes;
  }
  summary() {
    const settings = this.settings();
    const probe = this.probes().find(item => item.id === settings.probeId) || PROBES[0];
    const config = this.selected();
    return { name: config?.name || this.managedName(probe), probeId: probe.id, label: probe.label,
      summary: t("{0}\n接口来源：{1}\n板卡：{2}\n{3}\n点击切换调试接口；从“运行和调试”启动", probe.label, settings.probeSelection === 'user' ? t("用户选择") : t("板卡默认"), this.explorer.selection.board, config?.device || ''),
      error: t(this.currentError) };
  }
  invalidate() { this.catalogCache = undefined; }
  async choices() {
    const key = `${this.explorer.sdkRoot}:${this.folder.uri.fsPath}`;
    if (!this.catalogCache || this.catalogCache.key !== key) this.catalogCache = { key, value: debugCatalog(this.explorer.sdkRoot, this.folder.uri.fsPath, this.explorer.boards) };
    return this.catalogCache.value;
  }
  managedName(probe = this.probes().find(item => item.id === this.settings().probeId) || PROBES[0], configs = this.configs()) {
    const stem = debugName(probe);
    let name = stem;
    // An existing user profile with the same name must never be replaced.
    for (let index = 2; configs.some(config => !owned(config) && config.name === name); index++) name = `${stem}_${index}`;
    return name;
  }
  base(settings, id = settings.probeId) {
    const custom = id.startsWith('custom:') ? this.configs().find(config => config.name === id.slice(7) && !owned(config)) : undefined;
    return structuredClone(settings.templates[id] || custom || this.configs().find(config => !owned(config) && probeId(config) === id) || { type: 'cortex-debug', request: 'launch', servertype: PROBES.find(probe => probe.id === id)?.servertype || 'openocd', interface: 'jtag', runToEntryPoint: 'main' });
  }
  async options(settings, base, id = settings.probeId) {
    const choices = await this.choices();
    const defaults = choices.defaults[this.explorer.selection.board] || {};
    const selected = this.probes().find(probe => probe.id === id);
    if (!selected) throw new Error(t("调试接口已不存在，请重新选择。"));
    const probe = { ...selected, servertype: selected.custom ? base.servertype : selected.servertype };
    if (probe.custom) probe.file = settings.customFiles[id] || base.configFiles?.find(file => choices.probes.includes(file)) || base.configFiles?.[0] || '';
    const cmake = this.explorer.cmake;
    const defs = { ...cmake.get('configureSettings', {}), ...getDefinitions(cmake.get('configureArgs', [])) };
    const environment = { ...process.env, ...cmake.get('environment', {}), ...cmake.get('configureEnvironment', {}) };
    const triplet = defs.CUSTOM_TARGET_TRIPLET || 'riscv32-unknown-elf';
    const toolchain = this.explorer.selection.toolchain || environment.GNURISCV_TOOLCHAIN_PATH;
    const gdb = toolchain ? path.join(expandPath(toolchain, this.folder.uri.fsPath, environment), 'bin', `${triplet}-gdb${process.platform === 'win32' ? '.exe' : ''}`) : '';
    const gdbPath = gdb && (await fs.stat(gdb).catch(() => null))?.isFile() ? pathValue(gdb, this.folder.uri.fsPath) : '';
    // Read a literal APP_NAME from the selected application, never from another sample's cache.
    const appCmake = this.explorer.selectedSample ? await readText(path.join(this.explorer.selectedSample.directory, 'CMakeLists.txt')) : '';
    const appName = appCmake.match(/^\s*set\s*\(\s*APP_NAME\s+["']?([\w.-]+)["']?\s*\)/mi)?.[1] || 'demo';
    const plan = typeof this.explorer.plan === 'function' ? this.explorer.plan() : null;
    const buildDirectory = plan?.buildDirectory || (this.explorer.workspaceKind === 'project' && this.explorer.selectedSample
      ? path.join(this.explorer.selectedSample.directory, 'build') : path.join(this.explorer.sdkRoot, 'build'));
    return { probe, defaults, choices, workspaceRoot: this.folder.uri.fsPath, sdkRoot: this.explorer.sdkRoot,
      executable: pathValue(path.join(buildDirectory, 'output', `${appName}.elf`), this.folder.uri.fsPath), gdbPath,
      openocdPath: this.vscode.workspace.getConfiguration('hpmExplorer', this.folder.uri).get('openocdPath', '') || environment.OPENOCD || '',
      followBoard: settings.followByProbe[id] !== false };
  }
  async revision() {
    const filename = path.join(this.folder.uri.fsPath, '.vscode/launch.json');
    const document = this.vscode.workspace.textDocuments.find(doc => path.resolve(doc.uri.fsPath).toLowerCase() === path.resolve(filename).toLowerCase());
    if (document?.isDirty) throw new Error(t("launch.json 有未保存的修改，请先保存文件，再重新载入调试配置。"));
    const text = await readText(filename);
    return { filename, text, signature: crypto.createHash('sha256').update(this.folder.uri.toString()).update(text).update(JSON.stringify(this.configs())).digest('hex') };
  }
  async write(next, before) {
    const previous = this.selected();
    const aliases = this.configs().filter(config => owned(config) && !managed(config));
    const compounds = this.launch.get('compounds', []);
    const referenced = name => compounds.some(compound => compound.configurations?.some(entry => typeof entry === 'string' ? entry === name : entry.name === name && (!entry.folder || entry.folder === this.folder.name)));
    // Preserve users' compound definitions verbatim. A hidden plugin-owned alias
    // keeps their old reference working after a generated launch name changes.
    if (previous && previous.name !== next.name && referenced(previous.name) && !aliases.some(config => config.name === previous.name)) aliases.push(previous);
    let text = patchLaunch(before.text, next, managed);
    for (const alias of aliases) {
      const updated = { ...next, name: alias.name, presentation: { group: ALIAS_GROUP, hidden: true } };
      text = patchLaunch(text, updated, config => owned(config) && !managed(config) && config.name === alias.name);
    }
    if (text === before.text) return;
    if ((await this.revision()).signature !== before.signature) throw new Error(t("launch.json 已改变，请重新载入后再保存。"));
    await fs.mkdir(path.dirname(before.filename), { recursive: true });
    if (before.text) {
      const backup = path.join(path.dirname(before.filename), `hpm-explorer.launch-backup.${Date.now()}.${crypto.randomBytes(3).toString('hex')}.jsonc`);
      await fs.writeFile(backup, before.text, { flag: 'wx' });
      this.explorer.output.appendLine(t("调试配置备份：{0}", backup));
    }
    if ((await this.revision()).signature !== before.signature) throw new Error(t("launch.json 已改变，请重新载入后再保存。"));
    await fs.writeFile(before.filename, text, 'utf8');
    // File edits are deliberately outside Configuration.update, which would
    // rewrite the entire configurations array and remove the user's comments.
    const expected = JSON.stringify(next);
    for (let attempt = 0; attempt < 80; attempt++) {
      if (JSON.stringify(this.selected()) === expected) return;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    throw new Error(t("调试配置已保存，但 VS Code 尚未载入，请重新加载窗口。"));
  }
  async hideNativeStatus() {
    const debug = this.vscode.workspace.getConfiguration('debug');
    if (debug.get('showInStatusBar') !== 'never') {
      if (!this.context.workspaceState.get('nativeDebugStatusBackup')) {
        const value = debug.inspect('showInStatusBar')?.workspaceValue;
        await this.context.workspaceState.update('nativeDebugStatusBackup', value === undefined ? { exists: false } : { exists: true, value });
      }
      await debug.update('showInStatusBar', 'never', 2);
    }
  }
  async sync() {
    if (!this.folder || !this.explorer.selectedBoard) return;
    if (this.pendingSync) return this.pendingSync;
    this.pendingSync = (async () => {
      const before = await this.revision();
      const settings = this.settings();
      const base = this.base(settings);
      const options = await this.options(settings, base);
      const next = automaticConfig(base, options);
      next.name = this.managedName(options.probe);
      next.presentation = { ...(next.presentation || {}), group: MANAGED_GROUP, order: 0, hidden: false };
      await this.write(next, before);
      await this.context.workspaceState.update(this.key, next.name);
      await this.hideNativeStatus();
      this.currentError = '';
      const targetKey = `${options.sdkRoot}:${this.explorer.selection.board}:${settings.probeId}:${options.executable}`;
      if (this.panel && this.lastTargetKey !== targetKey) this.post({ type: 'targetChanged', board: this.explorer.selection.board });
      this.lastTargetKey = targetKey;
      return next;
    })();
    try { return await this.pendingSync; } finally { this.pendingSync = undefined; }
  }
  async syncSafely() {
    try { return await this.sync(); }
    catch (error) { this.currentError = error.message; this.explorer.output.appendLine(t("调试配置未更新：{0}", error.message)); }
  }
  async selectProbe(id) {
    if (id === 'new') { this.createNext = true; this.open(); this.post({ type: 'model', model: await this.model() }); return; }
    this.createNext = false;
    if (id !== 'board-default' && !this.probes().some(probe => probe.id === id)) throw new Error(t("无效的调试接口。"));
    const before = this.settings();
    await this.context.workspaceState.update(this.settingsKey, { ...before, probeSelection: id === 'board-default' ? 'board' : 'user', probeId: id === 'board-default' ? boardProbeId(this.explorer.selectedBoard) : id });
    try { await this.sync(); }
    catch (error) { await this.context.workspaceState.update(this.settingsKey, before); throw error; }
    this.explorer.publish();
    return this.model();
  }
  async pickProbe(id) {
    const choice = id ? { id } : await this.vscode.window.showQuickPick([{label:t("使用板卡默认接口"),id:'board-default'}, ...this.probes().map(probe => ({ label: probe.label, id: probe.id, description: probe.custom ? t("自定义") : '' })), { label: t("$(add) 自定义接口…"), id: 'new' }], { title: t("HPM SDK · 选择调试接口"), placeHolder: t("仅更新配置，不启动调试") });
    if (choice) return this.selectProbe(choice.id);
  }
  async model() {
    const revision = await this.revision();
    const settings = this.settings();
    const base = this.base(settings);
    const options = await this.options(settings, base);
    let preview;
    let warning = this.currentError;
    try { preview = automaticConfig(base, options); }
    catch (error) { preview = base; warning = error.message; }
    preview.name = options.probe.custom ? options.probe.label : this.managedName(options.probe);
    return { values: valuesFromConfig(preview), originalName: options.probe.custom ? options.probe.label : '', revision: revision.signature,
      probes: this.probes(), probeId: settings.probeId, probeSelection: settings.probeSelection, defaultProbeLabel: this.probes().find(probe => probe.id === boardProbeId(this.explorer.selectedBoard))?.label || 'J-Link', probeFile: options.probe.custom ? options.probe.file : '', followBoard: options.followBoard,
      choices: options.choices, target: options.defaults, warning, launchName: this.managedName(options.probe),
      board: this.explorer.selection.board, workspace: this.folder.uri.fsPath, buildExecutable: options.executable, createCustom: !!this.createNext,
      openocdPath: options.openocdPath, cortexInstalled: !!this.vscode.extensions.getExtension('marus25.cortex-debug') };
  }
  async save(payload) {
    const before = await this.revision();
    if (payload.revision !== before.signature) throw new Error(t("工作区或 launch.json 已改变，请重新载入后再保存。"));
    const settings = this.settings();
    let id = payload.probeId || settings.probeId;
    const custom = payload.createCustom || id.startsWith('custom:');
    const configs = structuredClone(this.configs());
    const base = payload.createCustom ? this.base(settings) : this.base(settings, id);
    const values = { ...payload.values };
    if (!custom) { values.servertype = this.probes().find(probe => probe.id === id)?.servertype; values.name = this.managedName(); }
    let updated = updateConfig(base, values);
    if (custom) {
      const name = String(values.name || '').trim();
      if (!name) throw new Error(t("请输入自定义接口名称。"));
      const previous = payload.createCustom ? '' : id.slice(7);
      if (configs.some(config => config.name === name && config.name !== previous)) throw new Error(t("配置名称已存在，请使用其他名称。"));
      // Editing an imported user profile creates a plugin template; the user
      // profile itself is never renamed or modified.
      id = `custom:${name}`;
    }
    const nextSettings = structuredClone(settings);
    nextSettings.probeId = id;
    if (custom) nextSettings.probeSelection = 'user';
    nextSettings.templates[id] = updated;
    nextSettings.followByProbe[id] = payload.followBoard !== false;
    nextSettings.customFiles[id] = String(payload.probeFile || '').trim();
    // Build the custom probe descriptor before its source profile is persisted.
    let options;
    if (custom) {
      const currentId = settings.probeId;
      options = await this.options(settings, this.base(settings, currentId), currentId);
      options.probe = { id, label: updated.name, servertype: updated.servertype, custom: true, file: nextSettings.customFiles[id] || updated.configFiles?.[0] || '' };
      options.followBoard = nextSettings.followByProbe[id];
    } else options = await this.options(nextSettings, updated, id);
    updated = automaticConfig(updated, options);
    validateValues(valuesFromConfig(updated));
    const managedConfig = { ...updated, name: this.managedName(options.probe, configs), presentation: { ...(updated.presentation || {}), group: MANAGED_GROUP, order: 0, hidden: false } };
    await this.write(managedConfig, before);
    await this.context.workspaceState.update(this.settingsKey, nextSettings);
    await this.context.workspaceState.update(this.key, managedConfig.name);
    await this.hideNativeStatus();
    this.currentError = ''; this.createNext = false;
    this.explorer.publish();
    return this.model();
  }
  async resolve(folder, config) {
    await this.explorer.ready;
    if (!folder || folder.uri.toString() !== this.folder?.uri.toString() || (!owned(config) && config.name !== this.selected()?.name)) return config;
    try { await this.explorer.environmentSetup?.requireReady(); const next = await this.sync(); return owned(config) && !managed(config) ? { ...config, ...next, name: config.name, presentation: config.presentation } : { ...config, ...next }; }
    catch (error) { void this.vscode.window.showErrorMessage(t("HPM SDK 调试配置：{0}", error.message)); return undefined; }
  }
  open() {
    if (this.panel) { this.panel.reveal(this.vscode.ViewColumn.One); return; }
    const vscode = this.vscode;
    this.panel = vscode.window.createWebviewPanel('hpmExplorer.debugConfiguration', t("HPM SDK · 调试配置"), vscode.ViewColumn.One, { retainContextWhenHidden: true });
    this.render();
    const listener = this.panel.webview.onDidReceiveMessage(message => { void this.receive(message); });
    this.panel.onDidDispose(() => { this.panel = undefined; listener.dispose(); });
    this.context.subscriptions.push(this.panel);
  }
  render() {
    if (!this.panel) return;
    const vscode = this.vscode;
    this.panel.title = t('HPM SDK · 调试配置');
    const media = vscode.Uri.joinPath(this.context.extensionUri, 'media');
    this.panel.webview.options = { enableScripts: true, localResourceRoots: [media] };
    this.panel.webview.html = renderHtml({ cssUri: this.panel.webview.asWebviewUri(vscode.Uri.joinPath(media, 'debug.css')).toString(), scriptUri: this.panel.webview.asWebviewUri(vscode.Uri.joinPath(media, 'debug.js')).toString(), cspSource: this.panel.webview.cspSource, template: 'debug.html' });
  }

  post(message) {
    if (message.message) message = { ...message, message: t(message.message) };
    if (message.model?.warning) message = { ...message, model: { ...message.model, warning: t(message.model.warning) } };
    if (this.panel) void this.panel.webview.postMessage(message);
  }
  async receive(message) {
    if (!message || typeof message.command !== 'string') return;
    if (this.busy) return;
    this.busy = true; this.post({ type: 'busy', busy: true });
    try {
      if (['ready', 'load'].includes(message.command)) this.post({ type: 'model', model: await this.model() });
      else if (message.command === 'selectProbe') {
        const model = await this.explorer.execute('selectDebugProbe', { id: message.id });
        if (model) this.post({ type: 'model', model, saved: true });
      } else if (message.command === 'save') this.post({ type: 'model', model: await this.explorer.execute('saveDebug', message), saved: true });
      else if (message.command === 'browse' && ['executable', 'svdFile', 'serverpath', 'gdbPath', 'configFiles', 'searchDir', 'probeFile'].includes(message.field)) {
        const filters = { executable: { ELF: ['elf', 'axf', 'out'], [t("所有文件")]: ['*'] }, svdFile: { SVD: ['xml', 'svd'], [t("所有文件")]: ['*'] }, configFiles: { [t("OpenOCD 配置")]: ['cfg'], [t("所有文件")]: ['*'] }, probeFile: { [t("OpenOCD 探针")]: ['cfg'] } }[message.field];
        const selected = await pickPath(this.vscode, { title: t("选择 {0}", message.field), value: String(message.value || '').split('\n')[0], directoriesOnly: message.field === 'searchDir', filters, openLabel: t("选择"), workspaceRoot: this.folder.uri.fsPath });
        if (selected) this.post({ type: 'browse', field: message.field, value: pathValue(selected, this.folder.uri.fsPath) });
      } else if (message.command === 'installCortex') {
        await this.vscode.commands.executeCommand('workbench.extensions.installExtension', 'marus25.cortex-debug');
        this.post({ type: 'installed', installed: !!this.vscode.extensions.getExtension('marus25.cortex-debug') });
      }
    } catch (error) { this.post({ type: 'error', message: error.message || String(error) }); }
    finally { this.busy = false; this.post({ type: 'busy', busy: false }); }
  }
}

module.exports = { DebugView };
