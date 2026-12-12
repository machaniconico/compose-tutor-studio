import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const ORDER = '@layer reset, tokens, legacy, base, layout, components, utilities, overrides;';
const read = (path: string): string => readFileSync(join(root, path), 'utf8');
const withoutComments = (css: string): string => css.replace(/\/\*[\s\S]*?\*\//g, '');

/** Top-level statements and block preludes, i.e. everything outside any `{}`. */
function topLevelPreludes(css: string): string[] {
  const preludes: string[] = [];
  let depth = 0;
  let buffer = '';
  for (const char of withoutComments(css)) {
    if (depth === 0 && (char === '{' || char === ';')) {
      preludes.push(buffer.trim());
      buffer = '';
    }
    if (char === '{') depth += 1;
    else if (char === '}') depth -= 1;
    else if (depth === 0 && char !== ';') buffer += char;
  }
  expect(depth).toBe(0);
  expect(buffer.trim()).toBe('');
  return preludes;
}

const cssFiles = readdirSync(join(root, 'src'), { recursive: true, encoding: 'utf8' })
  .filter((name) => name.endsWith('.css'))
  .map((name) => relative(root, join(root, 'src', name)));

describe('CSS cascade layers', () => {
  // An unlayered rule beats every layer, including high contrast.
  it.each(cssFiles)('%s keeps every rule inside a layer', (file) => {
    for (const prelude of topLevelPreludes(read(file))) {
      expect(prelude).toMatch(/^@(layer|keyframes)\b/);
    }
  });

  it('declares the layer order before any other stylesheet can create a layer', () => {
    expect(read('src/main.tsx').match(/^import .*$/m)?.[0]).toBe("import './cascadeLayers.css';");
    expect(withoutComments(read('src/cascadeLayers.css')).trim()).toBe(ORDER);
    const inline = read('index.html').match(/<style>([\s\S]*?)<\/style>/)?.[1] ?? '';
    expect(topLevelPreludes(inline)).toEqual([ORDER.slice(0, -1), '@layer reset']);
  });

  it('keeps high contrast and reduced motion on top', () => {
    const styles = read('src/styles.css');
    const overrides = styles.slice(styles.indexOf('@layer overrides {'));
    expect(overrides).toContain(":root[data-theme='high-contrast'] {");
    expect(overrides).toContain(":root[data-theme='high-contrast'] :focus-visible");
    // `!important` reverses layer order, so the motion guard sits in the first layer.
    const reset = styles.slice(styles.indexOf('@layer reset {'), styles.indexOf('@layer overrides {'));
    expect(reset).toContain('prefers-reduced-motion: reduce');
    expect(reset).toContain('animation-duration: 0.01ms !important');
  });
});
