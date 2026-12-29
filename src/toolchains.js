'use strict';

const { t } = require('./i18n');

const fs = require('node:fs/promises');
const path = require('node:path');
const { expandPath } = require('./configuration');

const VARIANTS = ['gcc', 'nds-gcc', 'nds-llvm', 'zcc'];
const LABELS = { gcc: 'GCC', 'nds-gcc': 'Andes GCC', 'nds-llvm': 'Andes LLVM', zcc: 'ZCC' };
const ZCC_URL = 'https://www.terapines.com/products/zcc';
function compilerName(variant, triplet = 'riscv32-unknown-elf') {
  return variant === 'zcc' ? 'zcc' : variant === 'nds-llvm' ? 'riscv32-elf-clang' : variant === 'nds-gcc' ? 'riscv32-elf-gcc' : `${triplet}-gcc`;
}
function downloadHint(variant, { detected = '', packaged = false } = {}) {
  const label = LABELS[variant] || variant;
  if (packaged) return variant === 'zcc'
    ? t("环境包中没有 ZCC 工具链。请点击 GNURISCV_TOOLCHAIN_PATH 右侧的“下载安装”自动下载安装（也可以从兆松科技官网 {0} 手动下载），安装后选择工具链根目录。", ZCC_URL)
    : t("环境包中没有 {0} 工具链。请点击 GNURISCV_TOOLCHAIN_PATH 右侧的“下载安装”获取 {0} 工具链，或手动安装后选择工具链根目录。", label);
  if (!detected) return variant === 'zcc'
    ? t("请选择工具链目录，或点击“下载安装”获取 ZCC 工具链（官网：{0}）。", ZCC_URL)
    : t("请选择工具链目录，或点击“下载安装”获取 {0} 工具链。", label);
  return variant === 'zcc'
    ? t("所选目录中没有 ZCC 编译器（检测到：{0}）。请点击 GNURISCV_TOOLCHAIN_PATH 右侧的“下载安装”自动下载安装（也可以从兆松科技官网 {1} 手动下载），安装后选择工具链根目录。", detected, ZCC_URL)
    : t("所选目录中没有 {0} 编译器（检测到：{1}）。请点击 GNURISCV_TOOLCHAIN_PATH 右侧的“下载安装”获取 {0} 工具链，或手动安装后选择工具链根目录。", label, detected);
}
async function inspectToolchain(value, { preferred = 'gcc', triplet = 'riscv32-unknown-elf', workspaceRoot = process.cwd(), environment = process.env, strict = false } = {}) {
  const input = expandPath(String(value || '').trim().replace(/^"(.*)"$/, '$1'), workspaceRoot, environment);
  if (!input) return { root: '', variant: '', candidates: [], error: strict
    ? downloadHint(preferred)
    : t("请选择 GCC、ZCC 或 Andes 工具链目录。") };
  let root = path.resolve(workspaceRoot, input);
  const stat = await fs.stat(root).catch(() => null);
  if (stat?.isFile()) root = path.dirname(root);
  if (path.basename(root).toLowerCase() === 'bin') root = path.dirname(root);
  const candidates = [];
  for (const variant of VARIANTS) {
    const compiler = path.join(root, 'bin', compilerName(variant, triplet) + (process.platform === 'win32' ? '.exe' : ''));
    if ((await fs.stat(compiler).catch(() => null))?.isFile()) candidates.push({ variant, compiler, label: LABELS[variant] });
  }
  const matched = candidates.find(candidate => candidate.variant === preferred);
  const chosen = matched || (!strict && candidates.length === 1 ? candidates[0] : null);
  if (chosen) return { root, variant: chosen.variant, compiler: chosen.compiler, label: chosen.label, candidates };
  if (candidates.length) {
    const detected = candidates.map(item => item.label).join('、');
    return { root, variant: '', candidates, error: strict
      ? downloadHint(preferred, { detected })
      : t("此目录包含 {0}，请在工具链类型中选择。", detected) };
  }
  return { root, variant: '', candidates, error: t("未找到受支持的编译器。请选择包含 bin 的 GCC、ZCC 或 Andes 工具链根目录。") };
}
module.exports = { VARIANTS, LABELS, ZCC_URL, compilerName, downloadHint, inspectToolchain };
