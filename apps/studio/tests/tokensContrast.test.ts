import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const src = join(dirname(fileURLToPath(import.meta.url)), '..', 'src');
const read = (path: string): string =>
  readFileSync(join(src, path), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');

const tokensCss = read('styles/tokens.css');

/** Custom properties declared in the block(s) whose selector is exactly `selector`. */
function declarations(selector: string): Map<string, string> {
  const found = new Map<string, string>();
  for (const [, prelude, body] of tokensCss.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    if (prelude?.trim() !== selector) continue;
    for (const [, name, value] of (body ?? '').matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)) {
      found.set(name!, value!.trim());
    }
  }
  expect(found.size, selector).toBeGreaterThan(0);
  return found;
}

const base = declarations(':root');
const themes = {
  dark: base,
  light: new Map([...base, ...declarations(":root[data-theme='light']")]),
  'high-contrast': new Map([...base, ...declarations(":root[data-theme='high-contrast']")]),
};

function resolve(theme: Map<string, string>, name: string): string {
  const value = theme.get(name);
  if (value === undefined) throw new Error(`undefined token: ${name}`);
  const alias = value.match(/^var\((--[\w-]+)\)$/)?.[1];
  return alias ? resolve(theme, alias) : value;
}

/** WCAG 2.x relative luminance. Only opaque #rrggbb is accepted on purpose. */
function luminance(theme: Map<string, string>, name: string): number {
  const value = resolve(theme, name);
  expect(value, name).toMatch(/^#[0-9a-f]{6}$/i);
  const [r, g, b] = [1, 3, 5].map((start) => {
    const channel = parseInt(value.slice(start, start + 2), 16) / 255;
    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}

function contrast(theme: Map<string, string>, a: string, b: string): number {
  const [low, high] = [luminance(theme, a), luminance(theme, b)].sort((x, y) => x - y);
  return (high! + 0.05) / (low! + 0.05);
}

const SURFACES = ['--bg-canvas', '--bg-panel', '--bg-elevated'];
const ROLES = ['--role-chord', '--role-scale', '--role-outside'];

describe.each(Object.entries(themes))('%s theme tokens', (_name, theme) => {
  it('keeps canvas darker than panel, and panel darker than elevated', () => {
    const [canvas, panel, elevated] = SURFACES.map((surface) => luminance(theme, surface));
    expect(canvas).toBeLessThan(panel!);
    expect(panel).toBeLessThan(elevated!);
  });

  it.each(['--text', '--text-dim'])('%s meets AA (4.5:1) on every surface', (text) => {
    // --bg-control も部品の塗りとして文字が載る。
    for (const surface of [...SURFACES, '--bg-control']) {
      expect(contrast(theme, text, surface), `${text} on ${surface}`).toBeGreaterThanOrEqual(4.5);
    }
  });

  it('keeps hover text and keyboard focus visible', () => {
    for (const text of ['--text', '--text-dim']) {
      expect(contrast(theme, text, '--surface-hover')).toBeGreaterThanOrEqual(4.5);
    }
    for (const surface of [...SURFACES, '--bg-input', '--surface-hover']) {
      expect(contrast(theme, '--focus-ring', surface)).toBeGreaterThanOrEqual(3);
    }
  });

  it('increases grid contrast from subdivision to beat to bar', () => {
    const sub = contrast(theme, '--grid-sub', '--bg-input');
    const beat = contrast(theme, '--grid-beat', '--bg-input');
    const bar = contrast(theme, '--grid-bar', '--bg-input');
    expect(beat).toBeGreaterThan(sub);
    expect(bar).toBeGreaterThan(beat);
    expect(bar).toBeGreaterThanOrEqual(3);
  });

  it.each(ROLES)('%s stands out at 3:1 or more on every surface', (role) => {
    for (const surface of SURFACES) {
      expect(contrast(theme, role, surface), `${role} on ${surface}`).toBeGreaterThanOrEqual(3);
    }
  });
});

describe('token contract', () => {
  it('keeps the selected chord chip focus outline at 3:1 or more in High Contrast', () => {
    expect(contrast(themes['high-contrast'], '--accent-contrast', '--accent-strong'))
      .toBeGreaterThanOrEqual(3);
  });

  it('keeps the legacy names pointing at the new tokens', () => {
    expect(base.get('--bg-app')).toBe('var(--bg-canvas)');
    expect(base.get('--chord-tone')).toBe('var(--role-chord)');
    expect(base.get('--scale-in')).toBe('var(--role-scale)');
  });

  // legacy などの強いレイヤーで再定義すると、ここで検査した値が画面に出なくなる。
  it('is the only stylesheet that defines these tokens', () => {
    const names = new Set(Object.values(themes).flatMap((theme) => [...theme.keys()]));
    const others = readdirSync(src, { recursive: true, encoding: 'utf8' })
      .filter((file) => file.endsWith('.css') && !file.endsWith('tokens.css'));
    for (const file of others) {
      const redefined = [...read(file).matchAll(/(?:^|[;{])\s*(--[\w-]+)\s*:/g)]
        .map((match) => match[1]!)
        .filter((name) => names.has(name));
      expect(redefined, file).toEqual([]);
    }
  });

  it('is loaded right after the layer order declaration', () => {
    const imports = read('main.tsx').match(/^import '.*\.css';$/gm);
    expect(imports?.slice(0, 2)).toEqual([
      "import './cascadeLayers.css';",
      "import './styles/tokens.css';",
    ]);
  });
});
