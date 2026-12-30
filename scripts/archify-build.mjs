#!/usr/bin/env node
// P4-6(2026-09-06):从 `architecture/*.json` 现场重新生成同名 `.html`。
//
// 背景:archify 生成的 `.html` 是内联 SVG + 主题切换脚本的自包含产物,单张
// 700KB+;`.json` 源码才几 KB 到十几 KB。以前两样都进 git,现在只有 `.json`
// 进(见 .gitignore 里 P4-6 那段注释),`.html` 改成用这份脚本按需重新生成。
//
// ⚠️ 这不是一个能在任意机器/CI 上跑的"标准构建步骤"——它依赖 archify 这个
// Claude Code **技能**,不是 npm 包,没有稳定的安装路径可以写进 package.json
// 直接 `require`。技能装在哪儿因机器、因技能版本更新而变(常见落点是
// `~/.cache/archify-skill/version-<hash>/` 或 `~/Library/Caches/archify-skill/
// version-<hash>/`,`<hash>` 会随技能升级而变)。这个脚本尽量自动找,找不到就
// 报清楚原因退出,不假装成功。
//
// 用法:
//   node scripts/archify-build.mjs             # 重建全部 architecture/*.json
//   node scripts/archify-build.mjs 06 09        # 只重建文件名前缀匹配的那几张
//   ARCHIFY_BIN=/path/to/archify.mjs node scripts/archify-build.mjs   # 手动指定

import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..');
const ARCH_DIR = path.join(REPO_ROOT, 'architecture');

/** 找 archify.mjs 的物理路径。手动指定优先,其次几个常见缓存落点里选版本号最大的那个。 */
function findArchifyBin() {
  if (process.env.ARCHIFY_BIN) {
    if (!existsSync(process.env.ARCHIFY_BIN)) {
      throw new Error(`ARCHIFY_BIN 指向的路径不存在:${process.env.ARCHIFY_BIN}`);
    }
    return process.env.ARCHIFY_BIN;
  }
  if (process.env.ARCHIFY_SKILL_DIR) {
    const bin = path.join(process.env.ARCHIFY_SKILL_DIR, 'bin', 'archify.mjs');
    if (!existsSync(bin)) throw new Error(`ARCHIFY_SKILL_DIR 下没有找到 bin/archify.mjs:${bin}`);
    return bin;
  }
  const candidates = [
    path.join(homedir(), '.cache', 'archify-skill'),
    path.join(homedir(), 'Library', 'Caches', 'archify-skill')
  ];
  for (const dir of candidates) {
    if (!existsSync(dir)) continue;
    const versions = readdirSync(dir)
      .filter((d) => d.startsWith('version-'))
      .sort()
      .reverse(); // 版本目录名按字典序取最新的一个,足够用——真要精确选还得读 skill-release.json
    for (const v of versions) {
      const bin = path.join(dir, v, 'bin', 'archify.mjs');
      if (existsSync(bin)) return bin;
    }
  }
  return null;
}

const archifyBin = findArchifyBin();
if (!archifyBin) {
  console.error(
    '找不到 archify 技能的 bin/archify.mjs。这个脚本只在装过 archify 技能的机器上能跑——\n' +
      '  · 如果你在用 Claude Code 且这台机器装过 archify,先让它跑一次 archify 技能(哪怕只是 `archify examples`),\n' +
      '    它会把技能解到 ~/.cache/archify-skill/(或 macOS 的 ~/Library/Caches/archify-skill/)下,再重跑这个脚本。\n' +
      '  · 也可以手动指定:ARCHIFY_BIN=/path/to/archify.mjs node scripts/archify-build.mjs\n' +
      '  · 只是想看某张图长什么样,直接开对应的 architecture/NN-*.json 用 archify 技能临时渲一份 —— 不用非得跑这个脚本。'
  );
  process.exit(1);
}

/**
 * 交给 archify 的那份源。archify 见到 `sources[]` 就要求 `meta.repository`(一个和 origin 对得上的
 * GitHub 地址),没有就拒绝出图 —— 所以没写 `meta.repository` 的图,去掉 `sources` 再交给它。
 * `.json` 里的 `sources` 不动,`check-staleness.mjs` 要用。
 */
function specForArchify(spec, jsonPath, tmpDir) {
  if (spec.meta?.repository || !spec.components?.some((c) => c.sources)) return jsonPath;
  const components = spec.components.map(({ sources, ...rest }) => rest);
  const stripped = path.join(tmpDir, path.basename(jsonPath));
  writeFileSync(stripped, JSON.stringify({ ...spec, components }, null, 2));
  return stripped;
}

const filterPrefixes = process.argv.slice(2);
const files = readdirSync(ARCH_DIR)
  .filter((f) => f.endsWith('.json') && !f.endsWith('.visual-check.json') && f !== 'revisions.json')
  .filter((f) => filterPrefixes.length === 0 || filterPrefixes.some((p) => f.startsWith(p)))
  .sort();

if (files.length === 0) {
  console.log('没有匹配的 architecture/*.json,什么都不做。');
  process.exit(0);
}

let ok = 0;
let failed = 0;
const tmpDir = mkdtempSync(path.join(tmpdir(), 'archify-build-'));

for (const file of files) {
  const jsonPath = path.join(ARCH_DIR, file);
  let spec;
  try {
    spec = JSON.parse(readFileSync(jsonPath, 'utf8'));
  } catch (err) {
    console.error(`[跳过] ${file}:JSON 解析失败(${err.message})`);
    failed++;
    continue;
  }
  const diagramType = spec.diagram_type;
  const output = spec.meta?.output;
  if (!diagramType || !output) {
    console.error(`[跳过] ${file}:缺 diagram_type 或 meta.output,不是一份合规的 archify 源`);
    failed++;
    continue;
  }
  const outputPath = path.join(REPO_ROOT, output);
  const args = ['deliver', diagramType, specForArchify(spec, jsonPath, tmpDir), outputPath, '--quality', spec.meta?.quality_profile || 'showcase', '--json'];
  if (diagramType === 'architecture') args.push('--repo-root', REPO_ROOT);
  console.log(`→ ${file} (${diagramType}) …`);
  try {
    execFileSync('node', [archifyBin, ...args], { cwd: REPO_ROOT, stdio: 'inherit' });
    ok++;
  } catch (err) {
    console.error(`[失败] ${file}:archify deliver 非零退出(${err.status ?? err.message})`);
    failed++;
  }
}

rmSync(tmpDir, { recursive: true, force: true });
console.log('');
console.log(`完成:${ok} 张成功,${failed} 张失败。`);
if (failed > 0) process.exit(1);
