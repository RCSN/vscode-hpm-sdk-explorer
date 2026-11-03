'use strict';

const { t } = require('./i18n');

const fs = require('node:fs/promises');
const path = require('node:path');

const FALLBACK_MODES = ['ram', 'flash_xip', 'flash_sdram_xip', 'flash_uf2', 'flash_sdram_dfu', 'flash_dfu', 'sec_core_img', 'flash_xip_hybrid'];
const MODE_DESCRIPTIONS = {
  ram: t("RAM 运行"), flash_xip: t("Flash 就地执行"), flash_sdram_xip: t("Flash XIP，使用 SDRAM"),
  flash_uf2: t("UF2 固件"), flash_sdram_dfu: t("DFU 固件，使用 SDRAM"), flash_dfu: t("DFU 固件"),
  sec_core_img: t("从核镜像"), flash_xip_hybrid: t("Flash XIP 混合模式")
};

function slash(value) { return value.replace(/\\/g, '/'); }

function stripCmakeComments(text) {
  return text.replace(/#\[(=*)\[[\s\S]*?\]\1\]/g, '').replace(/#[^\r\n]*/g, '');
}

function isApplication(text) {
  return /\bfind_package\s*\(\s*["']?hpm-sdk(?:["']|\s|\))/i.test(stripCmakeComments(text));
}

function skipDirectory(name) {
  return name.startsWith('.') || /^(?:build(?:$|[-_])|.*[-_]build(?:$|[-_])|cmake-build|cmakefiles$|node_modules$|segger_embedded_studio$|output$)/i.test(name);
}

async function readText(filename) {
  try { return await fs.readFile(filename, 'utf8'); }
  catch (error) { if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return ''; throw error; }
}

function readmeTitle(text, fallback) {
  for (const line of text.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const value = line.trim().replace(/^#+\s*/, '');
    if (value && !value.startsWith('..') && !/^[-=~^*`_:#]+$/.test(value)) return value.slice(0, 160);
  }
  return fallback;
}

async function describeSample(sdkRoot, directory, entries) {
  const names = entries ? entries.map(entry => entry.name) : await fs.readdir(directory);
  const readme = ['README_zh.rst', 'README_zh.md', 'README.md', 'README_en.rst', 'README.rst'].find(name => names.includes(name));
  const relativePath = slash(path.relative(sdkRoot, directory));
  return {
    id: slash(path.resolve(directory)), directory: path.resolve(directory), relativePath,
    name: path.basename(directory), category: relativePath.startsWith('samples/') ? relativePath.split('/')[1] : relativePath.split('/')[0],
    title: readmeTitle(readme ? await readText(path.join(directory, readme)) : '', path.basename(directory)),
    readme: readme ? path.join(directory, readme) : null,
    metadata: names.includes('app.yaml') ? path.join(directory, 'app.yaml') : null
  };
}

async function scanSamples(sdkRoot, roots = ['samples', 'unit_test']) {
  const samples = [];
  const warnings = [];
  const visited = new Set();
  async function walk(directory) {
    const resolved = path.resolve(directory);
    const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    if (visited.has(key)) return;
    visited.add(key);
    let entries;
    try { entries = await fs.readdir(resolved, { withFileTypes: true }); }
    catch (error) { if (error.code !== 'ENOENT') warnings.push(`${resolved}: ${error.message}`); return; }
    if (entries.some(entry => entry.name === 'CMakeLists.txt' && entry.isFile())) {
      try {
        if (isApplication(await readText(path.join(resolved, 'CMakeLists.txt')))) samples.push(await describeSample(sdkRoot, resolved, entries));
      } catch (error) { warnings.push(`${resolved}: ${error.message}`); }
    }
    // Do not follow symlinks: custom search roots can still explicitly name external directories.
    for (const entry of entries) if (entry.isDirectory() && !skipDirectory(entry.name)) await walk(path.join(resolved, entry.name));
  }
  for (const root of roots) await walk(path.resolve(sdkRoot, root));
  samples.sort((a, b) => a.relativePath.localeCompare(b.relativePath, 'en'));
  return { samples, warnings };
}

async function scanBoards(sdkRoot, extraRoots = []) {
  const boards = new Map();
  const warnings = [];
  for (const root of [path.join(sdkRoot, 'boards'), ...extraRoots.map(item => path.resolve(sdkRoot, item))]) {
    let entries;
    try { entries = await fs.readdir(root, { withFileTypes: true }); }
    catch (error) { if (error.code !== 'ENOENT') warnings.push(`${root}: ${error.message}`); continue; }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
      const yaml = await readText(path.join(root, entry.name, `${entry.name}.yaml`));
      if (!/^board:\s*(?:#.*)?$/m.test(yaml)) continue;
      const soc = yaml.match(/^\s+soc:\s*["']?([\w-]+)/m)?.[1] || '';
      boards.set(entry.name, {
        name: entry.name, soc, openocdProbe: yaml.match(/^\s+openocd-probe:\s*["']?([\w.-]+)/m)?.[1] || '', directory: path.join(root, entry.name),
        searchPath: path.resolve(root) === path.resolve(sdkRoot, 'boards') ? null : root
      });
    }
  }
  return { boards: [...boards.values()].sort((a, b) => a.name.localeCompare(b.name, 'en')), warnings };
}

async function loadModes(sdkRoot) {
  const cmake = stripCmakeComments(await readText(path.join(sdkRoot, 'cmake', 'application.cmake')));
  const list = cmake.match(/set\s*\(\s*supported_hpm_build_types\s+"([\w|;]+)"\s*\)/i)?.[1];
  return (list ? list.split(/[|;]/) : FALLBACK_MODES).filter(Boolean).map(name => ({ name, description: t(MODE_DESCRIPTIONS[name] || name) }));
}

module.exports = { slash, readText, stripCmakeComments, isApplication, skipDirectory, readmeTitle, describeSample, scanSamples, scanBoards, loadModes };
