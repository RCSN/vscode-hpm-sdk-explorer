'use strict';

const { t } = require('./i18n');

const fs = require('node:fs/promises');
const path = require('node:path');
const { expandPath } = require('./configuration');

const VARIANTS = ['gcc', 'nds-gcc', 'nds-llvm', 'zcc'];
const LABELS = { gcc: 'GCC', 'nds-gcc': 'Andes GCC', 'nds-llvm': 'Andes LLVM', zcc: 'ZCC' };
function compilerName(variant, triplet = 'riscv32-unknown-elf') {
  return variant === 'zcc' ? 'zcc' : variant === 'nds-llvm' ? 'riscv32-elf-clang' : variant === 'nds-gcc' ? 'riscv32-elf-gcc' : `${triplet}-gcc`;
}
async function inspectToolchain(value, { preferred = 'gcc', triplet = 'riscv32-unknown-elf', workspaceRoot = process.cwd(), environment = process.env } = {}) {
  const input = expandPath(String(value || '').trim().replace(/^"(.*)"$/, '$1'), workspaceRoot, environment);
  if (!input) return { root: '', variant: '', candidates: [], error: t("请选择 GCC、ZCC 或 Andes 工具链目录。") };
  let root = path.resolve(workspaceRoot, input);
  const stat = await fs.stat(root).catch(() => null);
  if (stat?.isFile()) root = path.dirname(root);
  if (path.basename(root).toLowerCase() === 'bin') root = path.dirname(root);
  const candidates = [];
  for (const variant of VARIANTS) {
    const compiler = path.join(root, 'bin', compilerName(variant, triplet) + (process.platform === 'win32' ? '.exe' : ''));
    if ((await fs.stat(compiler).catch(() => null))?.isFile()) candidates.push({ variant, compiler, label: LABELS[variant] });
  }
  const chosen = candidates.find(candidate => candidate.variant === preferred) || (candidates.length === 1 ? candidates[0] : null);
  if (chosen) return { root, variant: chosen.variant, compiler: chosen.compiler, label: chosen.label, candidates };
  if (candidates.length) return { root, variant: '', candidates, error: t("此目录包含 {0}，请在工具链类型中选择。", candidates.map(item => item.label).join('、')) };
  return { root, variant: '', candidates, error: t("未找到受支持的编译器。请选择包含 bin 的 GCC、ZCC 或 Andes 工具链根目录。") };
}
module.exports = { VARIANTS, LABELS, compilerName, inspectToolchain };
