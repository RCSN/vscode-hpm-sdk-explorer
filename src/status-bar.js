'use strict';

const { t } = require('./i18n');

const DEFINITIONS = [
  { key: 'sample', priority: 16, command: 'hpmExplorer.selectSample', name: "HPM SDK：选择示例" },
  { key: 'board', priority: 15, command: 'hpmExplorer.selectBoard', name: "HPM SDK：选择开发板" },
  { key: 'memory', priority: 14, command: 'hpmExplorer.selectMemory', name: "HPM SDK：选择运行模式" },
  { key: 'buildType', priority: 13, command: 'hpmExplorer.selectBuildType', name: "HPM SDK：选择编译配置" },
  { key: 'compiler', priority: 12, command: 'hpmExplorer.selectCompiler', name: "HPM SDK：选择编译器" },
  { key: 'debugProbe', priority: 11, command: 'hpmExplorer.selectDebugProbe', name: "HPM SDK：选择调试接口" },
  { key: 'debugConfiguration', priority: 10, command: 'hpmExplorer.debugConfiguration', name: "HPM SDK：调试配置" },
  { key: 'environment', priority: 9, command: 'hpmExplorer.environment', name: "HPM_SDK环境配置" },
  { key: 'createProject', priority: 8, command: 'hpmExplorer.createProject', name: "HPM SDK：新建工程" }
];

const COMPILER_LABELS = { gcc: 'GCC', zcc: 'ZCC', 'nds-gcc': 'Andes GCC', 'nds-llvm': 'Andes LLVM' };
function compilerVariant(state) {
  const variant = state?.toolchainVariant || state?.environment?.values?.HPM_SDK_TOOLCHAIN_VARIANT || 'gcc';
  return COMPILER_LABELS[variant] ? variant : 'gcc';
}

function statusLabels(state) {
  const sample = state.samples.find(item => item.id === state.selection.sampleId);
  const variant = compilerVariant(state);
  const compiler = COMPILER_LABELS[variant];
  const compatibility = sample?.compatibility;
  const detail = compatibility?.status === 'unsupported' ? t("\n当前板卡不支持：{0}", compatibility.reason) : '';
  const labels = {
    sample: { text: `$(file-code) ${sample?.statusLabel || sample?.name || t("选择示例")}`, tooltip: t("{0}\n\n点击选择当前板卡可用的示例{1}", sample ? t("当前示例：{0}\n\n{1}", sample.displayName || sample.name, sample.relativePath) : t("选择示例"), detail) },
    board: { text: `$(circuit-board) ${state.selection.board || t("选择板卡")}`, tooltip: t("点击选择开发板") },
    memory: { text: `$(package) ${state.selection.memory || t("运行模式")}`, tooltip: t("点击选择 HPM_BUILD_TYPE（运行与链接模式）") },
    buildType: { text: `$(settings-gear) ${state.selection.buildType || 'Debug / Release'}`, tooltip: t("点击选择 CMAKE_BUILD_TYPE（Debug / Release）") },
    compiler: { text: `$(code) ${t("编译器：{0}", compiler)}`, tooltip: t("当前编译器：{0}（{1}），点击切换 GCC / ZCC / Andes 编译器", compiler, variant) },
    debugProbe: { text: `$(plug) ${state.debug?.label || t("选择调试接口")}`, tooltip: state.debug?.summary || t("选择调试接口；从运行和调试启动") },
    debugConfiguration: { text: t("$(settings-gear) 调试配置"), tooltip: state.debug?.error ? t("调试配置：{0}", state.debug.error) : t("编辑调试接口与自动板卡配置") },
    environment: { text: t("{0} HPM_SDK环境配置", state.environment?.status === 'missing' || state.environment?.status === 'unconfigured' ? '$(warning)' : '$(tools)'), tooltip: state.environment?.status === 'ready' ? t("SDK 环境已就绪，点击查看配置") : Object.values(state.environment?.errors || {}).map(value => t(value)).join('\n') || t("打开 SDK、工具链和构建工具的环境配置") },
    createProject: { text: t("$(add) 新建HPM_SDK工程"), tooltip: t("在当前工作区新建 HPM SDK 工程（最小例程或自定义板卡例程）") }
  };
  return labels;
}

function createStatusBar(vscode, context) {
  const items = DEFINITIONS.map(definition => {
    const item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, definition.priority);
    item.name = t(definition.name);
    item.command = definition.command;
    context.subscriptions.push(item);
    return { item, key: definition.key, name: definition.name };
  });
  return {
    snapshot() { return items.map(({ item, key }) => ({ key, text: item.text, tooltip: item.tooltip, name: item.name, command: item.command })); },
    update(state) {
      const labels = statusLabels(state);
      const kind = state.workspaceKind || (state.workspace ? 'sdk' : '');
      for (const { item, key, name } of items) {
        item.name = t(name);
        item.text = labels[key].text;
        item.tooltip = labels[key].tooltip;
        let visible = false;
        if (key === 'environment') visible = !!state.workspace || !!state.workspaceAvailable;
        else if (key === 'createProject') visible = kind === 'empty' && (!!state.workspace || !!state.workspaceAvailable);
        else if (kind === 'sdk') visible = !!state.workspace;
        else if (kind === 'project') visible = !!state.workspace && state.sdkConfigured !== false;
        if (visible) item.show(); else item.hide();
      }
    }
  };
}

module.exports = { DEFINITIONS, COMPILER_LABELS, statusLabels, createStatusBar };
