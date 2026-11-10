#!/usr/bin/env node
/**
 * 架构与规则守卫（ARCH GATE）。规则说明见 docs/07-施工准则.md。
 *
 * 为什么存在：docs/07 的规则是给人看的，AI 会忽略、人也会忘。
 * 这个脚本是给机器看的：跑不过就是跑不过。
 *
 * 目录约定：包根是 src/<包名>/，不是 packages/。
 * 本项目是单应用，不需要 monorepo（workspaces / project references / 独立发布）。
 * 包边界由本脚本保证，与目录叫什么无关。
 *
 * 用法：
 *   node scripts/check-arch.mjs            检查，有违规则退出码 1
 *   node scripts/check-arch.mjs --verbose  额外打印每个包的行数
 *
 * 改架构时必须同时改两处：本文件 PACKAGES 表 + docs/04 §4.1 依赖矩阵。
 */
import { readdirSync, readFileSync, statSync, existsSync } from 'node:fs';
import { join, relative, dirname, resolve as resolvePath, sep } from 'node:path';

const ROOT = process.cwd();
const VERBOSE = process.argv.includes('--verbose');

/** 包根目录。 */
const PKG_ROOT = 'src';

/** 依赖矩阵：包名 -> 允许依赖的包。没列出来的包一律视为不存在。 */
const PACKAGES = {
  // ---- 支撑模块（不计入 11 个业务包）----
  config: ['contracts'],
  logger: [],
  inference: ['contracts', 'config', 'logger'],
  selector: ['contracts'],
  // ---- 11 个业务包 ----
  contracts: [],
  device: ['contracts'],
  actions: ['contracts', 'device'],
  perception: ['contracts', 'device', 'inference', 'selector'],
  target: ['contracts', 'inference'],
  plan: ['contracts', 'target'],
  explore: ['contracts', 'perception', 'actions', 'plan', 'inference'],
  store: ['contracts'],
  judge: ['contracts', 'store', 'selector', 'inference'],
  report: ['contracts', 'store'],
  runner: ['contracts', 'device', 'actions', 'perception', 'target', 'plan', 'explore', 'store'],
};

/** 应用层：允许依赖任意包；包不许反向依赖它。 */
const APP_ZONE = ['src/cli/'];

const LIMITS = {
  packageLines: 3000,
  totalLines: 15000,
  fileLines: 1500,
  fileLinesWarn: 900,
  legacyMaxFiles: 27,
};

const CONFIG_ZONE = ['src/config/'];
const DEVICE_PATH_ZONE = ['src/device/'];
const LOGGER_ZONE = ['src/logger/'];

const RULES = [
  ['ARCH-01', '依赖方向'],
  ['ARCH-02', '包规模'],
  ['ARCH-03', '配置硬编码'],
  ['ARCH-04', '日志出口'],
  ['ARCH-05', '类型逃逸'],
  ['ARCH-06', '文件规模'],
  ['ARCH-07', '存量棘轮'],
];

const rel = (p) => relative(ROOT, p).split(sep).join('/');

function walk(dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === 'dist' || name.startsWith('.')) continue;
    const full = join(dir, name);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (name.endsWith('.ts') && !name.endsWith('.d.ts')) out.push(full);
  }
  return out;
}

// 去掉注释但保留换行，保证行号准确；字符串内容保留，所以写死在字符串里的 URL 仍会被抓。
function stripComments(src) {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
    .replace(/^[ \t]*\/\/.*$/gm, (m) => m.replace(/[^\n]/g, ' '));
}

function lineOf(text, index) {
  let n = 1;
  for (let i = 0; i < index; i += 1) if (text[i] === '\n') n += 1;
  return n;
}

const inZone = (file, zones) => {
  const r = rel(file);
  return zones.some((z) => r.startsWith(z));
};

const isApp = (file) => inZone(file, APP_ZONE);

/** 从路径推断包名：src/<包名>/... 且包名在矩阵里。 */
const packageOf = (file) => {
  const m = /^src\/([^/]+)\//.exec(rel(file));
  if (!m) return null;
  return m[1] in PACKAGES ? m[1] : null;
};

const violations = [];
const add = (rule, file, line, msg) => violations.push({ rule, file: rel(file), line, msg });

const allSrc = walk(join(ROOT, PKG_ROOT));
const pkgFiles = allSrc.filter((f) => packageOf(f) !== null || isApp(f));
const legacyFiles = allSrc.filter((f) => packageOf(f) === null && !isApp(f));

// ---------- ARCH-01 依赖方向 ----------
for (const file of pkgFiles) {
  const code = stripComments(readFileSync(file, 'utf8'));
  const pkg = packageOf(file);
  const app = isApp(file);
  const allowed = new Set(pkg ? PACKAGES[pkg] || [] : []);
  const re = /(?:from\s+|import\s*\(\s*|require\s*\(\s*)['"]([^'"]+)['"]/g;
  let m;
  while ((m = re.exec(code)) !== null) {
    const spec = m[1];
    const line = lineOf(code, m.index);
    if (spec.startsWith('.')) {
      const r = rel(resolvePath(dirname(file), spec));
      const other = /^src\/([^/]+)\//.exec(r);
      if (!other) continue;
      const dep = other[1];
      if (!(dep in PACKAGES)) continue; // 指向存量区或普通子目录，交给 ARCH-07 管
      if (dep === pkg) continue;
      if (!app && !allowed.has(dep)) add('ARCH-01', file, line, pkg + ' 不允许依赖 ' + dep + '（见 docs/04 §4.1）');
    } else if (spec.startsWith('@agent/')) {
      const dep = spec.slice(7).split('/')[0];
      if (!(dep in PACKAGES)) add('ARCH-01', file, line, '依赖了不存在的包 @agent/' + dep);
      else if (!app && dep !== pkg && !allowed.has(dep)) add('ARCH-01', file, line, pkg + ' 不允许依赖 ' + dep);
    }
  }
}

// ---------- ARCH-02 包规模 ----------
const pkgLines = new Map();
for (const file of pkgFiles) {
  const pkg = packageOf(file);
  if (!pkg) continue;
  const n = readFileSync(file, 'utf8').split('\n').length;
  pkgLines.set(pkg, (pkgLines.get(pkg) || 0) + n);
}
let totalLines = 0;
for (const [pkg, n] of pkgLines) {
  totalLines += n;
  if (n > LIMITS.packageLines) add('ARCH-02', join(ROOT, PKG_ROOT, pkg), 0, '包 ' + pkg + ' 有 ' + n + ' 行，超过红线 ' + LIMITS.packageLines);
  else if (VERBOSE) console.log('   ' + pkg.padEnd(12) + n + ' 行');
}
if (totalLines > LIMITS.totalLines) add('ARCH-02', join(ROOT, PKG_ROOT), 0, 'src/ 各包共 ' + totalLines + ' 行，超过红线 ' + LIMITS.totalLines);

// ---------- ARCH-03 / 04 / 05 / 06 逐文件 ----------
const CONFIG_PATTERNS = [
  [/process\.env\b/g, 'process.env 只允许在 config 包读取', CONFIG_ZONE],
  [/https?:\/\//g, 'URL 字面量必须来自配置', []],
  [/\blocalhost\b|127\.0\.0\.1/g, '主机名必须来自配置', []],
  [/[A-Za-z_]*PORT\s*=\s*\d{2,5}\b/g, '端口字面量必须来自配置', []],
  [/\bcom\.[a-z0-9_]+(?:\.[a-z0-9_]+)+/gi, 'bundleName 必须来自配置', []],
  [/\/data\/local\/tmp/g, '设备路径常量只允许在 device 包', DEVICE_PATH_ZONE],
  [/\bsk-[A-Za-z0-9]{8,}/g, '密钥不许进代码', []],
];
const CONSOLE_RE = /\bconsole\.(?:log|info|warn|error|debug|trace)\s*\(/g;
const TYPE_ESCAPES = [
  [/\bas\s+any\b/g, 'as any'],
  [/:\s*any\b/g, ': any'],
  [/<any>/g, '<any>'],
  [/\bas\s+unknown\s+as\b/g, 'as unknown as'],
  [/@ts-ignore/g, '@ts-ignore'],
  [/@ts-expect-error/g, '@ts-expect-error'],
];

for (const file of pkgFiles) {
  const raw = readFileSync(file, 'utf8');
  const code = stripComments(raw);
  const lines = raw.split('\n').length;

  for (const [re, why, exempt] of CONFIG_PATTERNS) {
    if (exempt.length && inZone(file, exempt)) continue;
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(code)) !== null) add('ARCH-03', file, lineOf(code, m.index), why + '：' + m[0].trim());
  }

  if (!inZone(file, LOGGER_ZONE)) {
    CONSOLE_RE.lastIndex = 0;
    let m;
    while ((m = CONSOLE_RE.exec(code)) !== null) add('ARCH-04', file, lineOf(code, m.index), '禁止直接 console.*，用 logger');
  }

  for (const [re, why] of TYPE_ESCAPES) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(code)) !== null) add('ARCH-05', file, lineOf(code, m.index), '类型逃逸：' + why);
  }

  if (lines > LIMITS.fileLines) add('ARCH-06', file, 0, lines + ' 行，超过单文件红线 ' + LIMITS.fileLines);
  else if (VERBOSE && lines > LIMITS.fileLinesWarn) console.log('   接近红线 ' + rel(file) + ' ' + lines + ' 行');
}

// ---------- ARCH-07 存量棘轮 ----------
// 存量区 = src/ 下不属于任何包、也不属于 src/cli/ 的 .ts 文件。只许减少。
if (legacyFiles.length > LIMITS.legacyMaxFiles) {
  add('ARCH-07', join(ROOT, PKG_ROOT), 0, '存量区有 ' + legacyFiles.length + ' 个文件，超过棘轮上限 ' + LIMITS.legacyMaxFiles + '（只许减少，不许新增）');
}

// ---------- 输出 ----------
const byRule = new Map(RULES.map(([id]) => [id, []]));
for (const v of violations) {
  if (!byRule.has(v.rule)) byRule.set(v.rule, []);
  byRule.get(v.rule).push(v);
}

console.log('');
console.log('架构守卫 · ' + RULES.length + ' 条规则');
console.log('-'.repeat(66));
for (const [id, name] of RULES) {
  const list = byRule.get(id) || [];
  const mark = list.length === 0 ? 'OK  ' : 'FAIL';
  console.log(mark + ' ' + id + ' ' + name.padEnd(10) + (list.length === 0 ? '通过' : list.length + ' 处违规'));
  for (const v of list.slice(0, 20)) {
    console.log('       ' + v.file + (v.line ? ':' + v.line : '') + '  ' + v.msg);
  }
  if (list.length > 20) console.log('       ... 还有 ' + (list.length - 20) + ' 处');
}
console.log('-'.repeat(66));
console.log('包根：' + PKG_ROOT + '/<包名>/（不用 packages/）');
console.log('存量区：' + legacyFiles.length + ' 文件（棘轮上限 ' + LIMITS.legacyMaxFiles + '，只许减少）');
console.log('各包合计：' + pkgFiles.length + ' 文件 / ' + totalLines + ' 行（红线 ' + LIMITS.totalLines + '）');
console.log('');

if (violations.length > 0) {
  console.log('未通过：' + violations.length + ' 处违规。规则说明见 docs/07-施工准则.md');
  process.exit(1);
}
console.log('全部通过');
