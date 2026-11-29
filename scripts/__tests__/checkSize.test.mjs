import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, test } from 'node:test';

import { initialJsFiles } from '../checkSize.mjs';

const roots = [];

async function makeDist(files) {
  const root = await mkdtemp(join(tmpdir(), 'cts-size-'));
  roots.push(root);
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), content);
  }
  return root;
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

const html =
  '<script type="module" crossorigin src="/assets/entry.js"></script>' +
  '<link rel="modulepreload" crossorigin href="/assets/preloaded.js">';

test('counts static imports that have no modulepreload link, once each', async () => {
  const dist = await makeDist({
    'index.html': html,
    'assets/entry.js': 'import{a}from"./static.js";import"./preloaded.js";export{b}from"./reexport.js";',
    'assets/preloaded.js': 'import{a}from"./static.js";export const p=1;',
    'assets/static.js': 'export const a=1;',
    'assets/reexport.js': 'export const b=1;',
  });
  const files = (await initialJsFiles(dist)).map((f) => f.slice(dist.length + 1)).sort();
  assert.deepEqual(files, [
    'assets/entry.js',
    'assets/preloaded.js',
    'assets/reexport.js',
    'assets/static.js',
  ]);
});

test('excludes dynamic import() chunks', async () => {
  const dist = await makeDist({
    'index.html': html,
    'assets/entry.js':
      'const m=["assets/lazy.js"];const l=()=>import("./lazy.js");const k=()=>import("./lazy2.js").then(x=>x);',
    'assets/preloaded.js': 'export const p=1;',
    'assets/lazy.js': 'export const x=1;',
    'assets/lazy2.js': 'export const y=1;',
  });
  const files = (await initialJsFiles(dist)).map((f) => f.slice(dist.length + 1)).sort();
  assert.deepEqual(files, ['assets/entry.js', 'assets/preloaded.js']);
});
