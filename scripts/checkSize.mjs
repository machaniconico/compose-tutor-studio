import { gzipSync } from 'node:zlib';
import { readdir, readFile, stat } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'apps', 'studio');

const KiB = 1024;
const MiB = 1024 * KiB;

const budgets = {
  // Re-baselined for main on 2026-11-28 (measured JS 1437.6 KiB raw / 416.4 KiB gzip, CSS 101.2 KiB raw / 16.2 KiB gzip)
  // with about 10% headroom. The wave5 budgets (600/180/90 KiB) predate main's feature set.
  // 2026-11-28 (later): the wave5 port (P10-P53) grew JS to 1587 KiB raw / 465.4 KiB gzip and exceeded the
  // budget on main. Raised to keep ~12% headroom for the remaining port PRs (P3A, P42, P60-P62, P70).
  // Revisit with code splitting if the port finishes above ~500 KiB gzip.
  jsRaw: 1800 * KiB,
  jsGzip: 530 * KiB, // 全 JS チャンクの合計(遅延読み込み分を含む)
  // 起動時に読み込む JS(index.html の entry + modulepreload)の gzip。2026-11-29: エディタタブ
  // (ドラム/アレンジ/オートメーション/テンポ/テイク編集)を遅延読み込みにし、433.8 -> 379.8 KiB。
  // 合計は 505.1 -> 514.9 KiB(チャンク分割で gzip 効率が少し落ちる)。約 10% の余裕を持たせて 430 KiB。
  jsInitialGzip: 430 * KiB,
  cssRaw: 125 * KiB, // 2026-11-28: 107.2 KiB after the port; same headroom rule as JS
  cssGzip: 24 * KiB,
};

function formatBytes(value) {
  if (value >= MiB) return `${(value / MiB).toFixed(2)} MiB`;
  return `${(value / KiB).toFixed(1)} KiB`;
}

function pass(label, actual, budget) {
  console.log(`PASS ${label}: ${formatBytes(actual)} / ${formatBytes(budget)}`);
}

function fail(label, actual, budget) {
  throw new Error(`${label} is ${formatBytes(actual)}, over budget ${formatBytes(budget)}`);
}

function assertBudget(label, actual, budget) {
  if (actual > budget) fail(label, actual, budget);
  pass(label, actual, budget);
}

async function listAssetFiles(extension) {
  const assetsDir = join(root, 'dist', 'assets');
  let entries;
  try {
    entries = await readdir(assetsDir, { withFileTypes: true });
  } catch {
    throw new Error(`Missing ${assetsDir}. Run pnpm build before size checks.`);
  }
  const files = entries
    .filter((entry) => entry.isFile() && entry.name.endsWith(extension))
    .map((entry) => join(assetsDir, entry.name));
  if (files.length === 0) {
    throw new Error(`No ${extension} assets found in ${assetsDir}. Run pnpm build before size checks.`);
  }
  return files;
}

async function totalRawAndGzip(files) {
  let raw = 0;
  let gzip = 0;
  for (const file of files) {
    const contents = await readFile(file);
    raw += contents.byteLength;
    gzip += gzipSync(contents).byteLength;
  }
  return { raw, gzip };
}

// 起動時 JS = dist/index.html が <script src> / <link rel=modulepreload> で参照するファイル。
// Vite の manifest を有効にするとビルド設定(release-preflight の固定値)が変わるため、HTML から直接読む。
// 動的 import() のチャンクは含まれない。
async function initialJsFiles() {
  const html = await readFile(join(root, 'dist', 'index.html'), 'utf8');
  const refs = new Set();
  for (const match of html.matchAll(/<(?:script|link)\b[^>]*>/g)) {
    const tag = match[0];
    if (!/<script\b/.test(tag) && !/rel="modulepreload"/.test(tag)) continue;
    const ref = /(?:src|href)="([^"]+\.js)"/.exec(tag);
    if (ref) refs.add(join(root, 'dist', ref[1].replace(/^\//, '')));
  }
  if (refs.size === 0) throw new Error('No initial JS found in dist/index.html.');
  return [...refs];
}

async function checkWebAssets() {
  const initial = await totalRawAndGzip(await initialJsFiles());
  assertBudget('web JS gzip initial load', initial.gzip, budgets.jsInitialGzip);
  const js = await totalRawAndGzip(await listAssetFiles('.js'));
  const css = await totalRawAndGzip(await listAssetFiles('.css'));

  assertBudget('web JS raw total', js.raw, budgets.jsRaw);
  assertBudget('web JS gzip total', js.gzip, budgets.jsGzip);
  assertBudget('web CSS raw total', css.raw, budgets.cssRaw);
  assertBudget('web CSS gzip total', css.gzip, budgets.cssGzip);
}

try {
  await checkWebAssets();
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
