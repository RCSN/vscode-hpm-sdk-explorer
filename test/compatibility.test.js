'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { checkCompatibility, isExcludedTarget } = require('../src/compatibility');

async function findSdk() {
  if (process.env.HPM_SDK_BASE) return process.env.HPM_SDK_BASE;
  let directory = __dirname;
  while (path.dirname(directory) !== directory) {
    if (await fs.stat(path.join(directory, 'scripts', 'check_board_cap.py')).catch(() => null)) return directory;
    directory = path.dirname(directory);
  }
  return null;
}

async function fixture(t) {
  const sdk = await findSdk();
  if (!sdk) { t.skip('Set HPM_SDK_BASE to run tests against SDK checker scripts'); return null; }
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'hpm-explorer-compat-'));
  t.after(async () => {
    if (path.dirname(root) !== os.tmpdir() || !path.basename(root).startsWith('hpm-explorer-compat-')) throw new Error('Unexpected cleanup target');
    await fs.rm(root, { recursive: true, force: true });
  });
  async function write(name, value) { const filename = path.join(root, name); await fs.mkdir(path.dirname(filename), { recursive: true }); await fs.writeFile(filename, value); return filename; }
  for (const name of ['get_board_info.py', 'get_app_info.py', 'check_board_cap.py', 'check_excluded_targets.py']) await write(`scripts/${name}`, await fs.readFile(path.join(sdk, 'scripts', name)));
  await write('boards/evk/evk.yaml', 'board:\n  soc: HPMTEST\n  feature:\n    - board_codec\n  excluded_samples:\n    - samples/excluded\n');
  await write('soc/HPMTEST/HPMTEST/soc_modules.list', 'HPMSOC_HAS_HPMSDK_GPIO=y\n');
  await write('soc/HPMTEST/HPMTEST/hpm_soc_ip_feature.h', '#define HPM_IP_FEATURE_GPIO_TEST 1\n');
  const samples = [];
  for (const [id, yaml] of Object.entries({
    supported: 'dependency:\n  - gpio\n  - board_codec || board_other\n  - ip_feature_gpio_test\nexcluded_targets:\n  - flash_xip\n',
    missing: 'dependency:\n  - board_sdram\n',
    excluded: 'dependency:\n  - gpio\n'
  })) samples.push({ id, metadata: await write(`samples/${id}/app.yaml`, yaml) });
  samples.push({ id: 'plain', metadata: null });
  return { root, samples, board: { name: 'evk', directory: path.join(root, 'boards', 'evk') } };
}

test('uses SDK board, SOC IP, IP-feature, OR and excluded-sample rules in one batch', async t => {
  const data = await fixture(t); if (!data) return;
  const { results, warning } = await checkCompatibility(data.root, data.board, data.samples);
  assert.equal(warning, '');
  assert.equal(results.supported.status, 'supported');
  assert.equal(results.missing.status, 'unsupported');
  assert.match(results.missing.reason, /board_sdram/);
  assert.equal(results.excluded.status, 'unsupported');
  assert.match(results.excluded.reason, /excluded_samples/);
  assert.equal(results.plain.status, 'unrestricted');
  assert.equal(isExcludedTarget(results.supported, 'flash_xip', 'Debug'), true);
  assert.equal(isExcludedTarget(results.supported, 'flash_xip', 'Release'), false);
});

test('a checker failure is marked unknown rather than hiding all examples', async t => {
  const data = await fixture(t); if (!data) return;
  const { results, warning } = await checkCompatibility(data.root, data.board, data.samples, { pythonPath: path.join(data.root, 'missing-python') });
  assert.ok(warning);
  assert.equal(results.missing.status, 'unknown');
  assert.equal(results.plain.status, 'unrestricted');
});

test('MP3 regression: HPM5100EVK is rejected by the actual SDK board checker', async t => {
  const sdk = await findSdk(); if (!sdk) { t.skip('Set HPM_SDK_BASE'); return; }
  const { results, warning } = await checkCompatibility(sdk, { name: 'hpm5100evk', directory: path.join(sdk, 'boards', 'hpm5100evk') }, [
    { id: 'mp3', metadata: path.join(sdk, 'samples', 'audio_codec', 'decoder_mp3', 'app.yaml') }, { id: 'hello', metadata: null }
  ]);
  assert.equal(warning, '');
  assert.equal(results.mp3.status, 'unsupported');
  assert.match(results.mp3.reason, /board_sdram/);
  assert.equal(results.hello.status, 'unrestricted');
});
