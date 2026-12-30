/* global acquireVsCodeApi */
'use strict';
const t = window.HpmI18n.t;

(() => {
  const api = acquireVsCodeApi();
  const $ = id => document.getElementById(id);
  const saved = api.getState() || {};
  let state = null;
  let tab = saved.tab || 'all';
  let categoryFilter = saved.category || '';
  let limit = 120;
  $('search').value = saved.query || '';
  $('show-unsupported').checked = !!saved.showUnsupported;

  function send(command, extra = {}) { api.postMessage({ command, ...extra }); }
  function nextLanguage() { return /^en/i.test(state?.language || document.documentElement.lang) ? 'zh-cn' : 'en'; }
  function persist() { api.setState({ tab, query: $('search').value, category: $('category').value, showUnsupported: $('show-unsupported').checked }); }
  function text(id, value) { $(id).textContent = value; }
  function option(value, label) { const item = document.createElement('option'); item.value = value; item.textContent = label; return item; }

  function renderList() {
    if (!state) return;
    const terms = $('search').value.toLowerCase().trim().split(/\s+/).filter(Boolean);
    const favorites = new Set(state.favorites);
    let samples = state.samples.filter(sample => (!terms.length || terms.every(term => `${sample.relativePath} ${sample.title}`.toLowerCase().includes(term))) && (!$('category').value || sample.category === $('category').value));
    if (!$('show-unsupported').checked) samples = samples.filter(sample => sample.compatibility?.status !== 'unsupported');
    if (tab === 'favorites') samples = samples.filter(sample => favorites.has(sample.id));
    if (tab === 'recent') {
      const recent = new Map(state.recent.map((id, index) => [id, index]));
      samples = samples.filter(sample => recent.has(sample.id)).sort((a, b) => recent.get(a.id) - recent.get(b.id));
    }
    const fragment = document.createDocumentFragment();
    for (const sample of samples.slice(0, limit)) {
      const selected = sample.id === state.selection.sampleId;
      const unsupported = sample.compatibility?.status === 'unsupported';
      const row = document.createElement('div'); row.className = `sample-row${selected ? ' selected' : ''}${unsupported ? ' unsupported' : ''}`;
      const main = document.createElement('button'); main.className = 'sample-main'; main.title = `${sample.displayName || sample.name}\n${sample.relativePath}\n${sample.compatibility?.reason || ''}`;
      main.setAttribute('aria-pressed', String(selected)); main.disabled = state.busy;
      const glyph = document.createElement('span'); glyph.className = 'sample-glyph'; glyph.textContent = selected ? '›_' : '◇'; glyph.setAttribute('aria-hidden', 'true');
      const info = document.createElement('span'); info.className = 'sample-info';
      const title = document.createElement('span'); title.className = 'sample-title'; title.textContent = sample.displayName || sample.name;
      if (unsupported || sample.compatibility?.status === 'unknown') {
        const badge = document.createElement('span'); badge.className = 'support-badge'; badge.textContent = unsupported ? t("不支持") : t("待验证"); title.append(badge);
      }
      const subtitle = document.createElement('span'); subtitle.className = 'sample-subtitle'; subtitle.textContent = sample.relativePath.replace(/^samples\//, '');
      info.append(title, subtitle); main.append(glyph, info); main.addEventListener('click', () => send('chooseSample', { id: sample.id }));
      const star = document.createElement('button'); star.className = 'sample-star'; star.textContent = favorites.has(sample.id) ? '★' : '☆'; star.disabled = state.busy;
      star.setAttribute('aria-label', `${favorites.has(sample.id) ? t("取消收藏") : t("收藏")} ${sample.relativePath}`); star.setAttribute('aria-pressed', String(favorites.has(sample.id)));
      star.addEventListener('click', () => send('toggleFavorite', { id: sample.id }));
      row.append(main, star); fragment.append(row);
    }
    $('sample-list').replaceChildren(fragment);
    $('no-results').hidden = samples.length > 0;
    $('no-results').textContent = tab === 'favorites' && !terms.length ? t("还没有收藏。点击示例右侧的 ☆，把常用工程放在这里。") : tab === 'recent' && !terms.length ? t("选过的示例会保存在这里。") : t("没有找到匹配的示例。试试其他关键词，或右键示例目录设为当前示例。");
    $('show-more').hidden = samples.length <= limit;
    text('result-count', t("{0} 个匹配 · 共 {1} 个示例", samples.length, state.samples.length));
    persist();
  }

  function render(next) {
    state = next;
    const kind = state.workspaceKind || (state.workspace?.kind) || (state.workspace ? 'sdk' : '');
    const empty = !state.workspace || kind === 'empty';
    const projectMode = kind === 'project';
    const sdkConfigured = state.sdkConfigured !== false;
    const working = state.busy || state.scanning || state.checkingCompatibility;
    $('app').setAttribute('aria-busy', String(state.busy || state.scanning));
    $('content').hidden = empty;
    $('empty-workspace').hidden = !empty;
    $('browser').hidden = kind !== 'sdk';
    $('content').classList.toggle('project-mode', projectMode);
    if (empty) {
      const noWorkspace = !state.workspace;
      text('empty-title', noWorkspace ? t("打开一个 HPM SDK") : t("新建 HPM SDK 工程"));
      text('empty-description', noWorkspace ? t("在 VS Code 中打开 SDK 根目录，即可浏览示例和选择构建配置。") : t("当前工作区还没有 HPM SDK 工程。可以在这里创建工程并配置 SDK 环境。"));
      $('empty-create').hidden = noWorkspace;
    }
    text('workspace-name', state.workspace?.name || t("未选择 SDK 工作区"));
    const workspaceTitle = state.workspace
      ? [state.workspace.path, state.workspace.sdk ? `${t("SDK")}: ${state.workspace.sdk.path}` : ''].filter(Boolean).join('\n')
      : t("选择工作区（HPM SDK 或工程目录）");
    $('workspace').title = workspaceTitle;
    $('create-project-button').hidden = !state.workspace || kind === 'sdk';
    const sample = state.samples.find(item => item.id === state.selection.sampleId);
    const board = state.boards.find(item => item.name === state.selection.board);
    const unsupported = sample?.compatibility?.status === 'unsupported';
    const excludedTarget = `${state.selection.memory}_${state.selection.buildType}`.toLowerCase();
    const excludedMode = (sample?.compatibility?.excludedTargets || []).includes(excludedTarget);
    const fixedBoard = projectMode && !!state.project?.fixedBoard;
    const fixedMemory = projectMode && !!state.project?.fixedMemory;
    text('sample-caption', projectMode ? t("当前工程") : t("示例工程"));
    text('sample-name', sample?.displayName || sample?.name || t("选择一个示例"));
    text('sample-path', sample ? (projectMode ? sample.directory : sample.relativePath) : t("从下方列表开始"));
    $('selected-sample').title = sample?.displayName || sample?.name || t("选择一个示例");
    const warningLines = [...(state.project?.warnings || [])];
    if (fixedBoard) warningLines.unshift(t("工程 CMakeLists.txt 固定开发板：{0}", state.project.fixedBoard));
    if (fixedMemory) warningLines.unshift(t("工程 CMakeLists.txt 固定运行模式：{0}", state.project.fixedMemory));
    text('project-warning', warningLines.join('\n'));
    $('project-warning').hidden = !warningLines.length;
    text('board-name', board?.name || state.selection.board || t("选择开发板"));
    const boardHint = board ? `${board.soc || t("SOC 未标注")}${board.searchPath ? t(" · 自定义板卡") : t(" · SDK 板卡")}` : t("自动发现 SDK 与自定义板卡");
    text('board-soc', fixedBoard ? `${boardHint} · ${t("工程固定")}` : boardHint);
    $('memory').replaceChildren(...state.modes.map(mode => option(mode.name, mode.name)));
    for (const item of $('memory').options) item.disabled = (sample?.compatibility?.excludedTargets || []).includes(`${item.value}_${state.selection.buildType}`.toLowerCase());
    $('memory').value = state.selection.memory;
    const memoryHint = state.modes.find(mode => mode.name === state.selection.memory)?.description || t("选择固件运行与链接方式");
    text('memory-hint', fixedMemory ? `${memoryHint} · ${t("工程固定")}` : memoryHint);
    for (const button of document.querySelectorAll('[data-build-type]')) button.setAttribute('aria-pressed', String(button.dataset.buildType === state.selection.buildType));
    text('selection-state', state.busy ? t("处理中") : state.configured ? t("已配置") : state.applied ? t("待配置") : sample ? t("待应用") : t("待选择"));
    $('selection-state').classList.toggle('pending', !state.configured);
    text('toolchain-name', state.toolchain ? state.toolchain.split(/[\\/]/).filter(Boolean).pop() : t("尚未设置工具链"));
    $('toolchain-name').title = state.toolchain || t("选择 GNURISCV_TOOLCHAIN_PATH 目录");
    $('toolchain-dot').classList.toggle('missing', !state.toolchain);
    text('output-path', state.buildDirectory || t("选择示例与开发板后显示"));
    text('build-explanation', projectMode
      ? t("使用当前工程目录下的 build。切换配置时自动删除旧构建产物，再重新配置。")
      : t("统一使用 SDK 根目录下的 build。切换配置时自动删除旧构建产物，再重新配置。"));
    text('notice', unsupported ? t("{0} 不支持当前示例：{1}。请选择其他示例或板卡。", state.selection.board, sample.compatibility.reason) : excludedMode ? t("当前示例排除了 {0}/{1}，请选择其他运行模式或编译配置。", state.selection.memory, state.selection.buildType) : state.message || t("选择参数后，点击“应用选择”同步到 CMake Tools。"));
    $('notice').classList.toggle('error', state.error || unsupported || excludedMode);
    text('operation-state', state.scanning ? t("扫描中…") : state.busy ? t("处理中…") : state.error ? t("操作未完成") : t("就绪"));
    text('catalog-count', state.scanning ? t("扫描中…") : String(state.samples.length));
    text('board-filter-summary', state.checkingCompatibility ? t("正在检查板卡兼容性…") : t("{0} · 已排除 {1} 个不支持", state.selection.board || t("当前板卡"), state.compatibilitySummary?.unsupported || 0));
    text('compatibility-warning', state.compatibilityWarning || '');
    $('compatibility-warning').hidden = !state.compatibilityWarning;
    const category = categoryFilter;
    $('category').replaceChildren(option('', t("所有分类")), ...[...new Set(state.samples.map(sample => sample.category))].sort().map(name => option(name, name)));
    $('category').value = [...$('category').options].some(item => item.value === category) ? category : '';
    for (const element of document.querySelectorAll('[data-command]:not([data-command="selectLanguage"]), [data-build-type], #memory')) element.disabled = !!working;
    const languageButton = document.querySelector('[data-command="selectLanguage"]');
    if (languageButton) {
      languageButton.disabled = false;
      languageButton.title = nextLanguage() === 'en' ? t('切换为英文') : t('切换为简体中文');
      languageButton.setAttribute('aria-label', languageButton.title);
    }
    if (projectMode && state.samples.length <= 1) $('selected-sample').disabled = true;
    if (fixedBoard) $('board').disabled = true;
    if (fixedMemory) $('memory').disabled = true;
    const canBuild = !!state.workspace && kind !== 'empty' && sdkConfigured;
    for (const id of ['apply', 'configure', 'build']) $(id).disabled = !!working || !sample || !board || unsupported || excludedMode || !canBuild;
    const localizeAvailable = projectMode && !!sample && sdkConfigured;
    $('localize-project').hidden = !localizeAvailable || !!state.project?.localized;
    $('unlocalize-project').hidden = !localizeAvailable || !state.project?.localized;
    $('localize-project-main').hidden = !localizeAvailable || !!state.project?.localized;
    $('unlocalize-project-main').hidden = !localizeAvailable || !state.project?.localized;
    renderList();
  }

  for (const button of document.querySelectorAll('[data-command]')) button.addEventListener('click', () => {
    const command = button.dataset.command;
    send(command, command === 'selectLanguage' ? { value: nextLanguage() } : {});
  });
  for (const button of document.querySelectorAll('[data-build-type]')) button.addEventListener('click', () => send('chooseBuildType', { value: button.dataset.buildType }));
  for (const button of document.querySelectorAll('[data-tab]')) button.addEventListener('click', () => {
    tab = button.dataset.tab; limit = 120;
    for (const item of document.querySelectorAll('[data-tab]')) { const active = item.dataset.tab === tab; item.classList.toggle('active', active); item.setAttribute('aria-selected', String(active)); }
    renderList();
  });
  $('memory').addEventListener('change', event => send('chooseMemory', { value: event.target.value }));
  $('search').addEventListener('input', () => { limit = 120; renderList(); });
  $('category').addEventListener('change', () => { categoryFilter = $('category').value; limit = 120; renderList(); });
  $('show-unsupported').addEventListener('change', () => { limit = 120; renderList(); });
  $('show-more').addEventListener('click', () => { limit += 120; renderList(); });
  document.addEventListener('keydown', event => {
    if (event.key === '/' && !['INPUT', 'SELECT', 'TEXTAREA'].includes(document.activeElement.tagName)) { event.preventDefault(); $('search').focus(); }
    if (event.key === 'Escape' && document.activeElement === $('search')) { $('search').value = ''; renderList(); }
  });
  window.addEventListener('message', event => { if (event.data?.type === 'state') render(event.data.state); });
  for (const button of document.querySelectorAll('[data-tab]')) { const active = button.dataset.tab === tab; button.classList.toggle('active', active); button.setAttribute('aria-selected', String(active)); }
  send('ready');
})();
