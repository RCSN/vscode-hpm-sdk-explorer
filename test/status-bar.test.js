'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createStatusBar, statusLabels } = require('../src/status-bar');

const state = {
  workspace: { name: 'sdk' }, samples: [{ id: 'demo', name: 'master', relativePath: 'samples/spi/master' }],
  selection: { sampleId: 'demo', board: 'hpm5100evk', memory: 'flash_xip', buildType: 'Debug' }
};

test('status items expose build selectors, exactly two debug controls without a start command', () => {
  const items = [];
  const context = { subscriptions: [] };
  const vscode = { StatusBarAlignment: { Left: 1 }, window: { createStatusBarItem(_alignment, priority) {
    const item = { priority, show() { this.visible = true; }, hide() { this.visible = false; } }; items.push(item); return item;
  } } };
  const status = createStatusBar(vscode, context);
  status.update(state);
  assert.deepEqual(items.map(item => item.command), ['hpmExplorer.selectSample', 'hpmExplorer.selectBoard', 'hpmExplorer.selectMemory', 'hpmExplorer.selectBuildType', 'hpmExplorer.selectCompiler', 'hpmExplorer.selectDebugProbe', 'hpmExplorer.debugConfiguration', 'hpmExplorer.environment', 'hpmExplorer.createProject']);
  assert.ok(items.slice(0, 8).every(item => item.visible));
  assert.equal(items[8].visible, false);
  assert.ok(items.every(item => item.command !== 'hpmExplorer.localizeProject' && item.command !== 'hpmExplorer.unlocalizeProject'));
  assert.match(items[0].text, /master/);
  assert.equal(items[7].text, '$(tools) HPM_SDK环境配置');
  status.update({ ...state, selection: { ...state.selection, board: 'hpm6800evk', memory: 'ram', buildType: 'Release' } });
  assert.match(items[1].text, /hpm6800evk/);
  assert.match(items[2].text, /ram/);
  assert.match(items[3].text, /Release/);
  status.update({ ...state, workspace: null });
  assert.ok(items.every(item => !item.visible));
  assert.equal(context.subscriptions.length, 9);
});

test('status compiler entry shows the selected variant and can switch between GCC, ZCC and Andes', () => {
  for (const [variant, label] of Object.entries({ gcc: 'GCC', zcc: 'ZCC', 'nds-gcc': 'Andes GCC', 'nds-llvm': 'Andes LLVM' })) {
    const labels = statusLabels({ ...state, toolchainVariant: variant });
    assert.equal(labels.compiler.text, `$(code) 编译器：${label}`);
    assert.ok(labels.compiler.tooltip.includes(`当前编译器：${label}（${variant}）`));
  }
  const fromEnvironment = statusLabels({ ...state, environment: { values: { HPM_SDK_TOOLCHAIN_VARIANT: 'zcc' } } });
  assert.equal(fromEnvironment.compiler.text, '$(code) 编译器：ZCC');
  assert.equal(statusLabels({ ...state, toolchainVariant: 'unknown' }).compiler.text, '$(code) 编译器：GCC');
});

test('status sample tooltip identifies ambiguous paths and incompatible selections', () => {
  const labels = statusLabels({ ...state, samples: [{ ...state.samples[0], compatibility: { status: 'unsupported', reason: 'board_sdram' } }] });
  assert.match(labels.sample.tooltip, /samples\/spi\/master/);
  assert.match(labels.sample.tooltip, /board_sdram/);
});

test('status choices stay quiet during configuration and compatibility checks', () => {
  for (const flags of [{ configured: false }, { configured: true }, { busy: true }, { checkingCompatibility: true }]) {
    for (const label of Object.values(statusLabels({ ...state, ...flags }))) {
      assert.doesNotMatch(label.text, /sync|spin|warning/);
      assert.doesNotMatch(label.tooltip, /正在|同步|尚未|处理当前/);
    }
  }
  const labels = statusLabels({ ...state, debug: { name: 'HPM SDK', label: 'J-Link', summary: '选择接口' } });
  assert.equal(labels.debugProbe.text, '$(plug) J-Link');
  assert.equal(labels.debugConfiguration.text, '$(settings-gear) 调试配置');
  assert.equal(labels.startDebug, undefined);
});


test('the environment entry remains accessible before SDK detection and shows missing items', () => {
  const items = [];
  const vscode = { StatusBarAlignment: { Left: 1 }, window: { createStatusBarItem() { const item = { show() { this.visible = true; }, hide() { this.visible = false; } }; items.push(item); return item; } } };
  const status = createStatusBar(vscode, { subscriptions: [] });
  status.update({ ...state, workspace: null, workspaceAvailable: true, environment: { status: 'missing', errors: { OPENOCD: '找不到 OpenOCD' } } });
  assert.equal(items.filter(item => item.visible).length, 1);
  assert.equal(items[7].command, 'hpmExplorer.environment');
  assert.match(items[7].text, /warning/);
  assert.match(items[7].tooltip, /OpenOCD/);
});

const { withSampleLabels, width } = require('../src/sample-labels');
const sampleAt = relativePath => ({ id: relativePath, relativePath, name: relativePath.split('/').at(-1) });

test('homonymous examples identify protocol and mode without an HPM prefix', () => {
  const paths = [
    'samples/hello_world', 'samples/canopen/301/master',
    'samples/drivers/i2c/dma/master', 'samples/drivers/spi/interrupt/master',
    'samples/spi_components/full_duplex/dma/master', 'unit_test/drivers/spi/master',
    'samples/spi_components/half_duplex/polling/master'
  ];
  const samples = withSampleLabels(paths.map(sampleAt));
  assert.deepEqual(samples.map(sample => sample.displayName), [
    'hello_world', 'CANopen/301/master', 'I2C/DMA/master', 'SPI/IRQ/master',
    'SPI/full_duplex/DMA/master', 'unit_test/drivers/SPI/master',
    'SPI/half_duplex/polling/master'
  ]);
  for (const sample of samples) {
    const labels = statusLabels({ ...state, samples, selection: { ...state.selection, sampleId: sample.id } });
    assert.equal(labels.sample.text, `$(file-code) ${sample.statusLabel}`);
    assert.doesNotMatch(labels.sample.text, /HPM:|[\u3400-\u9fff]/);
    assert.doesNotMatch(sample.displayName, /[\u3400-\u9fff]/);
    assert.ok(labels.sample.tooltip.includes(sample.displayName));
    assert.ok(labels.sample.tooltip.includes(sample.relativePath));
  }
  assert.deepEqual(paths.map(sampleAt).map(item => item.displayName), paths.map(() => undefined));
});

test('abbreviation preserves driver/component distinctions and stays stable when filtering', () => {
  const input = ['samples/drivers/spi/dma/master', 'samples/spi_components/dma/master', 'samples/drivers/i2c/dma/master'].map(sampleAt);
  const samples = withSampleLabels(input);
  assert.equal(samples[0].displayName, 'drivers/SPI/DMA/master');
  assert.equal(samples[1].displayName, 'SPI_components/DMA/master');
  assert.equal(samples[2].displayName, 'I2C/DMA/master');
  const selected = samples[0];
  const render = list => statusLabels({ ...state, samples: list, selection: { ...state.selection, sampleId: selected.id } }).sample;
  assert.deepEqual(render(samples), render(samples.filter(item => item.id === selected.id)));
  assert.deepEqual(withSampleLabels([...input].reverse()).reverse(), samples);
  assert.ok(input.every(item => item.displayName === undefined));
});

test('long names respect the width limit and truncated collisions remain distinct', () => {
  const input = [
    'samples/very_long_shared_context/alpha/very_long_shared_example_name',
    'samples/very_long_shared_context/bravo/very_long_shared_example_name',
    'samples/这是很长很长很长很长的唯一示例名称'
  ].map(sampleAt);
  const samples = withSampleLabels(input);
  assert.equal(new Set(samples.map(item => item.statusLabel)).size, samples.length);
  assert.ok(samples.every(item => width(item.statusLabel) <= 30));
  assert.ok(samples.every(item => item.statusLabel.includes('…')));
  assert.ok(samples[0].statusLabel.endsWith(' [1]'));
  assert.ok(samples[1].statusLabel.endsWith(' [2]'));
  assert.deepEqual(withSampleLabels([...input].reverse()).reverse(), samples);
});


test('adding a truncation suffix cannot introduce collisions across separate groups', () => {
  const input = ['master', 'slave'].flatMap(role => ['1', '2'].map(version =>
    sampleAt(`unit_test/lwip/ptpd_${role}_v${version}/baremetal`)));
  const samples = withSampleLabels(input);
  assert.equal(new Set(samples.map(item => item.statusLabel)).size, samples.length);
  assert.ok(samples.every(item => width(item.statusLabel) <= 30));
  assert.deepEqual(withSampleLabels([...input].reverse()).reverse(), samples);
});

test('external project and empty workspaces show the create-project entry and hide selection controls without SDK', () => {
  const items = [];
  const vscode = { StatusBarAlignment: { Left: 1 }, window: { createStatusBarItem() { const item = { show() { this.visible = true; }, hide() { this.visible = false; } }; items.push(item); return item; } } };
  const status = createStatusBar(vscode, { subscriptions: [] });
  status.update({ ...state, workspace: { name: 'app', path: '/work/app', kind: 'project' }, workspaceKind: 'project', sdkConfigured: true, selection: state.selection });
  assert.equal(items[8].visible, false);
  assert.ok(items.slice(0, 8).every(item => item.visible));
  status.update({ ...state, workspace: { name: 'app', path: '/work/app', kind: 'project' }, workspaceKind: 'project', sdkConfigured: false, samples: [], selection: { ...state.selection, sampleId: '' } });
  assert.equal(items[0].visible, false);
  assert.equal(items[7].visible, true);
  assert.equal(items[8].visible, false);
  status.update({ ...state, workspace: { name: 'empty', path: '/work/empty', kind: 'empty' }, workspaceKind: 'empty', sdkConfigured: false, samples: [], selection: { sampleId: '', board: '', memory: 'flash_xip', buildType: 'Debug' } });
  assert.equal(items[7].visible, true);
  assert.equal(items[8].visible, true);
  assert.match(items[8].text, /\$\(add\)/);
  assert.equal(items[0].visible, false);
});
