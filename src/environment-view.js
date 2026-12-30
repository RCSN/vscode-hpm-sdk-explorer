'use strict';

const { t, localizeResult } = require('./i18n');

const path = require('node:path');
const { pickPath } = require('./path-picker');
const { renderHtml } = require('./webview');
const { FIELDS } = require('./environment');
const { inspectToolchain } = require('./toolchains');
const toolDownloads = require('./tool-downloads');
const extensions = require('./extensions');

class EnvironmentView {
  constructor(explorer, context, vscode) { this.explorer = explorer; this.context = context; this.vscode = vscode; this.busy = false; }

  open() {
    if (this.panel) { this.panel.reveal(this.vscode.ViewColumn.One); return; }
    const vscode = this.vscode;
    this.panel = vscode.window.createWebviewPanel('hpmExplorer.environment', t("HPM SDK · 环境配置"), vscode.ViewColumn.One, { retainContextWhenHidden: true });
    this.render();
    const subscription = this.panel.webview.onDidReceiveMessage(message => { void this.receive(message); });
    this.panel.onDidDispose(() => { this.panel = undefined; subscription.dispose(); });
  }

  render() {
    if (!this.panel) return;
    const vscode = this.vscode;
    this.panel.title = t('HPM SDK · 环境配置');
    const media = vscode.Uri.joinPath(this.context.extensionUri, 'media');
    this.panel.webview.options = { enableScripts: true, localResourceRoots: [media] };
    this.panel.webview.html = renderHtml({
      cssUri: this.panel.webview.asWebviewUri(vscode.Uri.joinPath(media, 'environment.css')).toString(),
      scriptUri: this.panel.webview.asWebviewUri(vscode.Uri.joinPath(media, 'environment.js')).toString(),
      cspSource: this.panel.webview.cspSource, template: 'environment.html'
    });
  }

  post(message) {
    if (message.result) message = { ...message, result: localizeResult(message.result) };
    if (message.validation) message = { ...message, validation: localizeResult(message.validation) };
    if (message.message) message = { ...message, message: t(message.message) };
    if (this.panel) void this.panel.webview.postMessage(message);
  }

  async receive(message) {
    if (!message || typeof message.command !== 'string') return;
    if (message.command === 'inspectToolchain') {
      const toolchain = await inspectToolchain(message.value, { preferred: message.variant, triplet: this.explorer.targetTriplet(), workspaceRoot: this.explorer.folder?.uri.fsPath || this.vscode.workspace.workspaceFolders?.[0]?.uri.fsPath || process.cwd(), environment: this.explorer.environmentSetup.variables });
      this.post({ type: 'toolchain', input: message.value, preferred: message.variant, toolchain }); return;
    }
    if (message.command === 'cancel') { this.panel?.dispose(); return; }
    if (this.busy) return;
    this.busy = true; this.post({ type: 'busy', busy: true });
    try {
      if (message.command === 'ready') {
        const model = await this.explorer.getEnvironmentDraft(true);
        this.post({ type: 'environment', ...model });
        if (model.validation) this.post({ type: 'validation', result: model.validation, initial: true });
      } else if (['detect', 'selectPackage', 'browsePackage'].includes(message.command)) {
        let packageRoot = message.packageRoot || '';
        if (message.command === 'browsePackage') {
          packageRoot = await pickPath(this.vscode, { title: t("选择包含 tools 和 toolchains 的 sdk_env 环境包"), value: this.explorer.environmentSetup.state.packageRoot || '', directoriesOnly: true, workspaceRoot: this.explorer.folder?.uri.fsPath || this.vscode.workspace.workspaceFolders?.[0]?.uri.fsPath || process.cwd() });
          if (!packageRoot) return;
        }
        const result = await this.explorer.execute('detectEnvironment', { values: message.values, changedFields: message.changedFields || [], packageRoot, scan: true, strictVariant: !!message.strictVariant });
        if (result) { this.post({ type: 'environment', ...(await this.explorer.getEnvironmentDraft(false)), values: result.values, resetToolOverrides: !!packageRoot }); this.post({ type: 'validation', result }); }
      }
      else if (message.command === 'browse') {
        if (!FIELDS.includes(message.field) || message.field === 'HPM_SDK_TOOLCHAIN_VARIANT') return;
        const directory = ['HPM_SDK_BASE', 'GNURISCV_TOOLCHAIN_PATH'].includes(message.field);
        const selected = await pickPath(this.vscode, {
          title: directory ? t("选择 {0} 根目录", message.field) : t("选择 {0} 程序", message.field),
          value: String(message.value || ''), directoriesOnly: directory,
          workspaceRoot: this.explorer.folder?.uri.fsPath || this.vscode.workspace.workspaceFolders?.[0]?.uri.fsPath || process.cwd()
        });
        if (selected) {
          const toolchain = message.field === 'GNURISCV_TOOLCHAIN_PATH' ? await inspectToolchain(selected, { preferred: message.variant, triplet: this.explorer.targetTriplet() }) : null;
          this.post({ type: 'browse', field: message.field, value: toolchain?.variant ? toolchain.root : selected, toolchain });
        }
      } else if (message.command === 'createProject') {
        const created = await this.explorer.execute('createProject', {});
        if (created && typeof this.explorer.getEnvironmentDraft === 'function') {
          const model = await this.explorer.getEnvironmentDraft(false);
          this.post({ type: 'environment', ...model });
        }
      } else if (message.command === 'check' || message.command === 'save' || message.command === 'autoSave') {
        const strictVariant = !!message.strictVariant;
        const result = message.command !== 'check'
          ? await this.explorer.execute('saveEnvironment', { values: message.values, changedFields: message.changedFields || [], strictVariant })
          : await this.explorer.validateEnvironment(message.values, { strictVariant });
        this.post({ type: 'validation', result });
      } else if (message.command === 'reloadWindow') {
        await this.context.workspaceState.update('environmentDraft', message.values);
        await this.vscode.commands.executeCommand('workbench.action.reloadWindow');
      } else if (message.command === 'installDependencies' || message.command === 'installCmakeTools') {
        await this.installDependencies(message);
      } else if (message.command === 'download' || message.command === 'downloadMissing') {
        const requested = message.command === 'download' ? [message.field] : message.fields;
        const variant = String(message.variant || message.values?.HPM_SDK_TOOLCHAIN_VARIANT || '').trim();
        await this.download(Array.isArray(requested) ? requested.filter(field => FIELDS.includes(field)) : [], { variant, open: message.command === 'download' });
      }
    } catch (error) { this.post({ type: 'error', message: error.message || String(error) }); }
    finally { this.busy = false; this.post({ type: 'busy', busy: false }); }
  }

  async installDependencies(message) {
    for (const item of extensions.missing(this.vscode).filter(entry => entry.required)) {
      try { await extensions.install(this.vscode, item.id); }
      catch (error) { this.post({ type: 'error', message: error.message || String(error) }); }
    }
    this.post({ type: 'extensions', extensions: extensions.status(this.vscode) });
    const result = await this.explorer.execute('detectEnvironment', { values: message.values, changedFields: message.changedFields || [], strictVariant: !!message.strictVariant });
    if (result) this.post({ type: 'validation', result });
  }

  async download(fields, { variant = '', open = false, platform = process.platform, arch = process.arch } = {}) {
    const available = [];
    for (const field of fields) {
      const fieldVariant = field === 'GNURISCV_TOOLCHAIN_PATH' ? variant : '';
      if (toolDownloads.artifactFor(field, platform, arch, fieldVariant)) { available.push({ field, variant: fieldVariant }); continue; }
      const guide = toolDownloads.guideFor(field, fieldVariant, platform, arch);
      if (guide) {
        this.post({ type: 'downloadGuide', field, label: guide.label, url: guide.url, message: guide.message });
        if (open) await this.openExternal(guide.url);
      } else {
        const label = toolDownloads.labelFor(field, fieldVariant);
        this.post({ type: 'downloadError', field, message: t("当前平台（{0}）没有可自动下载的 {1}，请手动选择已安装的程序。", toolDownloads.platformKey(platform, arch), t(label)) });
      }
    }
    if (!available.length) return;
    const pending = [];
    for (const item of available) {
      if (item.field === 'GNURISCV_TOOLCHAIN_PATH' && item.variant === 'zcc') {
        const existing = await toolDownloads.findInstalledZcc({ platform, arch, triplet: this.explorer.targetTriplet() });
        if (existing) {
          this.post({ type: 'downloadDone', field: item.field, value: existing.value, variant: 'zcc', destination: existing.value, existing: true });
          continue;
        }
      }
      pending.push(item);
    }
    if (!pending.length) return;
    const batch = pending.length > 1;
    let base = '';
    if (batch) {
      base = await this.vscode.window.showInputBox({
        title: t("选择工具安装根目录"),
        prompt: t("将在该目录下创建 {0} 子目录，可修改为任意路径。", pending.map(item => toolDownloads.componentFor(item.field, item.variant).directory).join('、')),
        value: toolDownloads.defaultInstallRoot(),
        validateInput: value => toolDownloads.validateDestination(value)
      });
      if (!base) { this.post({ type: 'notice', message: t("已取消下载。") }); return; }
      base = base.trim();
    }
    for (const item of pending) {
      const { field } = item;
      const component = toolDownloads.componentFor(field, item.variant);
      const destination = batch ? path.join(base, component.directory) : await this.vscode.window.showInputBox({
        title: t("下载 {0}", t(component.label)),
        prompt: component.installer
          ? t("将下载并安装到该目录（必须是空目录或尚未创建的目录），可修改为任意路径。")
          : t("将下载并解压到该目录（必须是空目录或尚未创建的目录），可修改为任意路径。"),
        value: toolDownloads.defaultDestination(field, item.variant),
        validateInput: value => toolDownloads.validateDestination(value)
      });
      if (!destination) { if (!batch) { this.post({ type: 'notice', message: t("已取消下载。") }); return; } continue; }
      const target = destination.trim();
      try {
        const installed = await toolDownloads.installComponent(field, target, {
          variant: item.variant,
          triplet: this.explorer.targetTriplet(),
          onProgress: progress => this.post({ type: 'downloadProgress', field, ...progress })
        });
        this.post({ type: 'downloadDone', field, value: installed.value, variant: installed.variant || '', destination: target });
      } catch (error) { this.post({ type: 'downloadError', field, message: error.message || String(error) }); }
    }
  }

  async openExternal(url) {
    try {
      if (!url || !this.vscode.env?.openExternal || !this.vscode.Uri?.parse) return;
      await this.vscode.env.openExternal(this.vscode.Uri.parse(url));
    } catch { /* Opening the browser is best-effort. */ }
  }
}

module.exports = { EnvironmentView };
