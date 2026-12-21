// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { act, cleanup, fireEvent, render, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { App } from '../src/App';
import { ShortcutHelpDialog } from '../src/features/common/ShortcutHelpDialog';
import { MixerStrip } from '../src/features/mixer/MixerStrip';
import { PianoRoll } from '../src/features/pianoRoll/PianoRoll';
import { useStore } from '../src/state/store';
import { installLocalStorage } from './localStorageStub';

const css = (path: string) =>
  readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../src', path + '.css'), 'utf8');

beforeEach(() => {
  installLocalStorage();
  localStorage.setItem('cts.onboarded', '1');
});
afterEach(cleanup);

it('scales the five text sizes from the root preference', () => {
  const scale = css('styles/themeScale');
  expect(scale).toMatch(/:root\s*\{\s*--ui-scale:\s*1;/);
  for (const [size, px] of Object.entries({ xs: 11.5, sm: 12.5, md: 14, lg: 16, xl: 20 })) {
    expect(scale).toContain(`--fs-${size}: calc(${px}px * var(--ui-scale))`);
  }
  expect(scale).toMatch(/:root\[data-font-scale='large'\]\s*\{\s*--ui-scale: 1\.12;/);
  expect(scale).toMatch(/:root\[data-font-scale='xlarge'\]\s*\{\s*--ui-scale: 1\.22;/);
  expect(css('styles/base')).toMatch(/body\s*\{[^}]*font-size: var\(--fs-md\)/);
});

it('cycles in both directions and skips collapsed or hidden areas', () => {
  const { container } = render(<App />);
  const move = (selector: string, shiftKey = false) => {
    expect(fireEvent.keyDown(document.activeElement!, { key: 'F6', shiftKey })).toBe(false);
    expect(document.activeElement?.closest(selector), selector).toBeTruthy();
  };
  const areas = ['.transport-bar', '.track-list', '.chord-lane', '.editor-area', '.inspector-panel', '.mixer-strip'];
  for (const area of [...areas, areas[0]!]) move(area);
  for (const area of [...areas].reverse()) move(area, true);
  for (const selector of ['.panel-collapse-btn', '.mixer-strip__toggle']) {
    container.querySelectorAll(selector).forEach((button) => fireEvent.click(button));
  }
  expect(container.querySelector('.is-left-collapsed.is-right-collapsed')).toBeTruthy();
  expect(container.querySelector('.mixer-strip.is-collapsed')).toBeTruthy();
  move('.chord-lane');
  move('.editor-area');
  move('.transport-bar');
  container.querySelector<HTMLElement>('.chord-lane')!.style.display = 'none';
  move('.editor-area');
  move('.transport-bar', true);
});

it('lists both shortcuts and keeps focus in a modal', () => {
  render(<App />);
  const dialog = render(<ShortcutHelpDialog onClose={() => undefined} />);
  expect(dialog.getByText('F6')).toBeTruthy();
  expect(dialog.getByText('Shift + F6')).toBeTruthy();
  const close = dialog.getByRole('button', { name: '閉じる' });
  close.focus();
  for (const shiftKey of [false, true]) {
    expect(fireEvent.keyDown(close, { key: 'F6', shiftKey })).toBe(false);
    expect(document.activeElement).toBe(close);
  }
});

it('cancels area shortcuts in modals that do not register with the dialog stack', () => {
  render(<App />);
  const { container } = render(<div role="dialog" aria-modal="true"><input aria-label="名前" /></div>);
  const input = within(container).getByRole('textbox', { name: '名前' });
  input.focus();
  for (const shiftKey of [false, true]) {
    expect(fireEvent.keyDown(input, { key: 'F6', shiftKey })).toBe(false);
    expect(document.activeElement).toBe(input);
  }
});

it('marks the same black pitches on keys and rows and distinguishes beats from bars', () => {
  const { container } = render(<PianoRoll />);
  const keys = container.querySelectorAll<HTMLElement>('.pr__key');
  const rows = container.querySelectorAll('.pr__row');
  expect(keys.length).toBeGreaterThan(12);
  expect(rows.length).toBe(keys.length);
  keys.forEach((key, index) => {
    const black = [1, 3, 6, 8, 10].includes(Number(key.dataset.midi) % 12);
    expect(key.classList.contains('is-black')).toBe(black);
    expect(rows[index]!.classList.contains('is-black')).toBe(black);
  });
  expect(container.querySelector('.pr__gridline.is-beat:not(.is-bar)')).toBeTruthy();
  expect(container.querySelector('.pr__gridline.is-bar')).toBeTruthy();
});

it('keeps black-key shading from overriding scale and hover backgrounds', () => {
  const styles = `${css('styles/pianoRoll')}\n${css('features/editor/editorPolish')}`
    .replace(/\/\*[\s\S]*?\*\//g, '');
  const backgrounds = [...styles.matchAll(/([^{}]+)\{([^{}]*)\}/g)]
    .filter(([, selector, body]) => selector!.includes('.pr__key.') && /\bbackground(?:-color)?\s*:/.test(body!));
  const key = document.createElement('div');
  for (const [states, expected] of [
    ['', ['is-black']],
    ['is-scale', ['is-scale']],
    ['is-hovered', ['is-hovered']],
    ['is-scale is-hovered', ['is-scale', 'is-hovered']],
  ] as const) {
    key.className = `pr__key is-black ${states}`;
    const matchingStates = backgrounds
      .map(([, selector]) => selector!.trim())
      .filter((selector) => key.matches(selector))
      .map((selector) => selector.match(/\.pr__key\.(is-[\w-]+)/)?.[1]);
    expect(matchingStates, key.className).toEqual(expected);
  }
});

it('uses the contrasting focus color for a selected chord chip in High Contrast', () => {
  const styles = css('styles/accessibility');
  expect(styles).toMatch(
    /:root\[data-theme='high-contrast'\]\s+\.chord-chip\.is-selected:focus-visible\s*\{[^}]*outline-color:\s*var\(--accent-contrast\)/,
  );
  expect(css('styles/editorBasics')).toMatch(/\.chord-chip\.is-selected\s*\{[^}]*background:\s*var\(--accent-strong\)/);
});

it('moves the mixer highlight with track selection', () => {
  const { container } = render(<MixerStrip />);
  const tracks = useStore.getState().project.tracks.filter((t) => t.type === 'instrument' || t.type === 'drum');
  expect(tracks.length).toBeGreaterThanOrEqual(2);
  for (const track of tracks.slice(0, 2)) {
    act(() => useStore.getState().selectTrack(track.id));
    const selected = container.querySelectorAll('.mix-ch.is-selected .mix-ch__name');
    expect(selected).toHaveLength(1);
    expect(selected[0]?.getAttribute('title')).toBe(track.name);
  }
});

it.each([
  ['features/common/panelLayout', 'panel-resizer'],
  ['styles/mixer', 'mixer-resizer'],
  ['styles/pianoRoll', 'pr__lane-resizer'],
])('keeps a visible keyboard outline in %s', (file, resizer) => {
  const styles = css(file);
  expect(styles).not.toMatch(/\boutline\s*:\s*(?:none|0(?:px)?)(?=[\s;!}]|$)/i);
  expect(styles).toMatch(new RegExp(`${resizer}:focus-visible[^}]*outline: 2px solid var\\(--focus-ring\\)`));
});
