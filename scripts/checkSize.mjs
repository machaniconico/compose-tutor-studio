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
  // 2026-12-05: Phase 1A (schema v13 MIDI CC64/CC1/CC11/PitchBend + ControllerLane + SMF) grew raw JS to ~1.77 MiB
  // while keeping initial gzip well under 410 KiB (382.1 KiB). Re-baselined with ~4.5% headroom.
  // 2026-12-13: Phase 1〜3 の UI/UX 改善後 (JS 1915.8 KiB raw / 589.3 KiB gzip, CSS 156.3 KiB raw / 26.8 KiB gzip)
  // に合わせて jsRaw / jsGzip / cssRaw / cssGzip を re-baseline (余裕は約 5〜12%)。jsInitialGzip は据え置き。
  // 2026-12-26: Phase 7A（Section Chain 展開 UI + MIDI Learn CC 割当）で 2021 KiB に到達。
  // 残る Phase 8A〜8B の非同期/既存モジュール UI 接続分を見込んで jsRaw / cssRaw を約 6% 余裕で re-baseline。jsInitialGzip は 410 KiB 据え置き。
  jsRaw: 2150 * KiB,
  // 全 JS チャンクの合計(遅延読み込み分を含む)。2026-12-01: US-013(#94)・書き出しチェック/履歴(#95)・
  // チュートリアル3段階フィードバック(#96)・録音ダイアログ遅延読込(#99)で 529.5 KiB。約 6% の余裕で 560 KiB。
  // 2026-12-26: Phase 6A（ステムZIP範囲指定・linearテンポランプ・AssetPool接続・AudioWarpランプ対応）後の
  // 620.2 KiB に合わせて jsGzip を re-baseline（余裕は約 5%）。
  jsGzip: 650 * KiB,
  // 起動時に読み込む JS(index.html の entry + modulepreload)の gzip。2026-11-29: エディタタブ遅延読込で
  // 433.8 -> 379.8 KiB。2026-12-01: 録音ダイアログ遅延読込(#99)で 368.9 KiB に縮小したため 430 -> 410 KiB へ引き締め。
  jsInitialGzip: 410 * KiB,
  cssRaw: 180 * KiB, // 2026-12-01: 122.2 KiB; 2026-12-13: 156.3 KiB; 2026-12-26: Phase 7A 168.6 KiB (+~6.5% headroom)
  cssGzip: 30 * KiB,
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

// 起動時 JS = dist/index.html の <script src>(entry)と <link rel=modulepreload>、さらに entry から
// 静的 import / re-export(`import x from"./a.js"`, `import"./a.js"`, `export{x}from"./a.js"`)で
// 辿れるファイルすべて(重複は 1 回だけ数える)。preload リンクだけだと、リンクの無い静的 import を取りこぼす。
// 動的 import() は設計上「遅延」として数えない。起動直後に無条件で動的 import() するコードは、この検査では見えない。
// Vite の manifest を有効にするとビルド設定(release-preflight の固定値)が変わるため、HTML とビルド済み JS から直接読む。
const STATIC_IMPORT = /(?:\bimport|\bexport)\s*(?:[^'"()`;]*?\bfrom\s*)?["'](\.{1,2}\/[^"']+\.js)["']/g;

export async function initialJsFiles(distDir) {
  const html = await readFile(join(distDir, 'index.html'), 'utf8');
  const queue = [];
  for (const match of html.matchAll(/<(?:script|link)\b[^>]*>/g)) {
    const tag = match[0];
    if (!/<script\b/.test(tag) && !/rel="modulepreload"/.test(tag)) continue;
    const ref = /(?:src|href)="([^"]+\.js)"/.exec(tag);
    if (ref) queue.push(join(distDir, ref[1].replace(/^\//, '')));
  }
  if (queue.length === 0) throw new Error('No initial JS found in dist/index.html.');
  const seen = new Set();
  while (queue.length > 0) {
    const file = queue.pop();
    if (seen.has(file)) continue;
    seen.add(file);
    const code = await readFile(file, 'utf8');
    for (const match of code.matchAll(STATIC_IMPORT)) {
      queue.push(resolve(dirname(file), match[1]));
    }
  }
  return [...seen];
}

async function checkWebAssets() {
  const initial = await totalRawAndGzip(await initialJsFiles(join(root, 'dist')));
  assertBudget('web JS gzip initial load', initial.gzip, budgets.jsInitialGzip);
  const js = await totalRawAndGzip(await listAssetFiles('.js'));
  const css = await totalRawAndGzip(await listAssetFiles('.css'));

  assertBudget('web JS raw total', js.raw, budgets.jsRaw);
  assertBudget('web JS gzip total', js.gzip, budgets.jsGzip);
  assertBudget('web CSS raw total', css.raw, budgets.cssRaw);
  assertBudget('web CSS gzip total', css.gzip, budgets.cssGzip);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    await checkWebAssets();
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
