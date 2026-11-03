'use strict';

const { t, localizeResult } = require('./i18n');

const { pickPath } = require('./path-picker');
const { renderHtml } = require('./webview');
const { FIELDS } = require('./environment');
const { inspectToolchain } = require('./toolchains');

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
        const result = await this.explorer.execute('detectEnvironment', { values: message.values, changedFields: message.changedFields || [], packageRoot, scan: true });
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
      } else if (message.command === 'check' || message.command === 'save' || message.command === 'autoSave') {
        const result = message.command !== 'check' ? await this.explorer.execute('saveEnvironment', { values: message.values, changedFields: message.changedFields || [] }) : await this.explorer.validateEnvironment(message.values);
        this.post({ type: 'validation', result });
      } else if (message.command === 'reloadWindow') {
        await this.context.workspaceState.update('environmentDraft', message.values);
        await this.vscode.commands.executeCommand('workbench.action.reloadWindow');
      } else if (message.command === 'installCmakeTools') {
        await this.vscode.commands.executeCommand('workbench.extensions.installExtension', 'ms-vscode.cmake-tools');
        this.post({ type: 'extension', installed: !!this.vscode.extensions.getExtension('ms-vscode.cmake-tools') });
        const result = await this.explorer.execute('detectEnvironment', { values: message.values, changedFields: message.changedFields || [] });
        if (result) this.post({ type: 'validation', result });
      }
    } catch (error) { this.post({ type: 'error', message: error.message || String(error) }); }
    finally { this.busy = false; this.post({ type: 'busy', busy: false }); }
  }
}

module.exports = { EnvironmentView };
