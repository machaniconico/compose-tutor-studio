// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { createEmptyProject } from '@cts/project-model';
import { ScoreView } from '../src/features/score/ScoreView';
import { ScorePane } from '../src/features/editor/ScorePane';
import { useStore } from '../src/state/store';
import {
  clearToastsForTest,
  getBridgeSnapshot,
} from '../src/state/tutorialBridgeStore';

const initialProject = useStore.getState().project;

function makeProject() {
  const project = createEmptyProject({
    title: '印刷テストの曲',
    bpm: 96,
    timeSignature: [3, 4],
    key: 'G',
    clock: () => new Date('2026-01-01T00:00:00.000Z'),
  });
  const track = project.tracks.find((candidate) => candidate.type === 'instrument')!;
  track.name = 'テスト旋律';
  return { project, track };
}

afterEach(() => {
  vi.unstubAllGlobals();
  clearToastsForTest();
  useStore.setState({ project: initialProject });
});

describe('ScoreView print layout', () => {
  it('shows the print button and print header metadata when an instrument track exists', () => {
    const { project, track } = makeProject();
    const { container } = render(<ScoreView project={project} trackId={track.id} />);

    expect(screen.getByRole('button', { name: '楽譜を印刷' })).toBeTruthy();
    const header = container.querySelector('.score-view__print-header');
    expect(header).toBeTruthy();
    expect(header!.textContent).toContain('印刷テストの曲');
    expect(header!.textContent).toContain('テスト旋律');
    expect(header!.textContent).toContain('96 BPM');
    expect(header!.textContent).toContain('3/4');
    expect(header!.textContent).toContain('G');
  });

  it('renders 無題の曲 when the project title is empty or whitespace-only', () => {
    for (const title of ['', '   ']) {
      const project = createEmptyProject({
        title,
        clock: () => new Date('2026-01-01T00:00:00.000Z'),
      });
      const track = project.tracks.find((candidate) => candidate.type === 'instrument')!;
      const { container, unmount } = render(
        <ScoreView project={project} trackId={track.id} />,
      );

      expect(container.querySelector('.score-view__print-title')?.textContent).toBe(
        '無題の曲',
      );
      unmount();
    }
  });

  it('prints both key and scale so major and minor are distinguishable', () => {
    const renderMeta = (key: 'C' | 'A', scale: 'major' | 'naturalMinor') => {
      const project = createEmptyProject({
        key,
        scale,
        clock: () => new Date('2026-01-01T00:00:00.000Z'),
      });
      const track = project.tracks.find((candidate) => candidate.type === 'instrument')!;
      const { container, unmount } = render(
        <ScoreView project={project} trackId={track.id} />,
      );
      const text = container.querySelector('.score-view__print-meta')?.textContent ?? '';
      unmount();
      return text;
    };

    const major = renderMeta('C', 'major');
    const minor = renderMeta('A', 'naturalMinor');
    expect(major).toContain('C 長調');
    expect(minor).toContain('A 短調');
    expect(major).not.toBe(minor);
  });

  it('calls onPrintScore instead of window.print when provided', () => {
    const { project, track } = makeProject();
    const onPrintScore = vi.fn();
    const windowPrint = vi.fn();
    vi.stubGlobal('print', windowPrint);
    render(
      <ScoreView project={project} trackId={track.id} onPrintScore={onPrintScore} />,
    );

    fireEvent.click(screen.getByRole('button', { name: '楽譜を印刷' }));
    expect(onPrintScore).toHaveBeenCalledTimes(1);
    expect(windowPrint).not.toHaveBeenCalled();
  });

  it('falls back to window.print and never throws when print is unavailable or fails', () => {
    const { project, track } = makeProject();
    const windowPrint = vi.fn();
    vi.stubGlobal('print', windowPrint);
    const first = render(<ScoreView project={project} trackId={track.id} />);
    fireEvent.click(screen.getByRole('button', { name: '楽譜を印刷' }));
    expect(windowPrint).toHaveBeenCalledTimes(1);
    first.unmount();

    vi.stubGlobal('print', undefined);
    const second = render(<ScoreView project={project} trackId={track.id} />);
    expect(() =>
      fireEvent.click(screen.getByRole('button', { name: '楽譜を印刷' })),
    ).not.toThrow();
    second.unmount();

    vi.stubGlobal('print', () => {
      throw new Error('printing blocked');
    });
    render(<ScoreView project={project} trackId={track.id} />);
    expect(() =>
      fireEvent.click(screen.getByRole('button', { name: '楽譜を印刷' })),
    ).not.toThrow();
  });

  it('does not render the print button or print header without an instrument track', () => {
    const { project } = makeProject();
    const withoutInstruments = {
      ...project,
      tracks: project.tracks.filter((track) => track.type !== 'instrument'),
    };
    const { container } = render(<ScoreView project={withoutInstruments} />);

    expect(screen.queryByRole('button', { name: '楽譜を印刷' })).toBeNull();
    expect(container.querySelector('.score-view__print-header')).toBeNull();
  });

  it('sets an SVG viewBox matching the score width and height', () => {
    const { project, track } = makeProject();
    const { container } = render(<ScoreView project={project} trackId={track.id} />);
    const svg = container.querySelector('svg')!;

    const width = svg.getAttribute('width');
    const height = svg.getAttribute('height');
    expect(Number(width)).toBeGreaterThan(0);
    expect(Number(height)).toBeGreaterThan(0);
    expect(svg.getAttribute('viewBox')).toBe(`0 0 ${width} ${height}`);
  });

  it('keeps print rules inside @layer components in editorTabGroups.css', () => {
    const root = join(dirname(fileURLToPath(import.meta.url)), '..');
    const css = readFileSync(
      join(root, 'src/features/editor/editorTabGroups.css'),
      'utf8',
    ).replace(/\/\*[\s\S]*?\*\//g, '');

    const printIndex = css.indexOf('@media print');
    expect(printIndex).toBeGreaterThanOrEqual(0);
    let depth = 0;
    for (const char of css.slice(0, printIndex)) {
      if (char === '{') depth += 1;
      else if (char === '}') depth -= 1;
    }
    expect(depth).toBe(1);
    expect(css).toContain('.score-view__print-header');
    expect(css).toContain('display: none');
    expect(css).toContain('#000');
    expect(css).toMatch(/@media print\s*\{[\s\S]*\.score-view__scroll > svg[\s\S]*height: auto;/);
  });

  it('isolates the score for printing only when the score view is mounted', () => {
    const root = join(dirname(fileURLToPath(import.meta.url)), '..');
    const css = readFileSync(
      join(root, 'src/features/editor/editorTabGroups.css'),
      'utf8',
    ).replace(/\/\*[\s\S]*?\*\//g, '');

    const printStart = css.indexOf('@media print');
    expect(printStart).toBeGreaterThanOrEqual(0);
    const open = css.indexOf('{', printStart);
    let depth = 0;
    let printBlock = '';
    for (let i = open; i < css.length; i += 1) {
      if (css[i] === '{') depth += 1;
      else if (css[i] === '}') {
        depth -= 1;
        if (depth === 0) {
          printBlock = css.slice(open + 1, i);
          break;
        }
      }
    }
    expect(printBlock).not.toBe('');

    const visibilityHiddenSelectors = Array.from(
      printBlock.matchAll(/([^{}]+)\{[^{}]*\bvisibility:\s*hidden\b[^{}]*\}/g),
      ([, selector]) => selector?.trim().replace(/\s+/g, ' '),
    );
    expect(visibilityHiddenSelectors).toEqual(['body:has(.score-view) *']);
    expect(printBlock).toMatch(/body:has\(\.score-view\)\s*\{[^}]*background:\s*#fff/);
    expect(printBlock).toMatch(
      /body:has\(\.score-view\) \.score-view,\s*body:has\(\.score-view\) \.score-view \*\s*\{[^}]*visibility:\s*visible/,
    );

    const hiddenBlock =
      printBlock.match(/body:has\(\.score-view\)\s+:is\([^{]+\)\s*\{[^}]*display:\s*none;/)?.[0] ?? '';
    expect(hiddenBlock).toContain('.chord-lane');
    expect(hiddenBlock).toContain('.timeline-ruler-wrap');
    expect(hiddenBlock).toContain('.score-view__header');
    expect(hiddenBlock).toContain('.score-view button');
    expect(hiddenBlock).toContain('display: none');

    expect(printBlock).toMatch(
      /\.score-view\s*\{[^}]*position:\s*absolute;[^}]*top:\s*0;[^}]*left:\s*0;[^}]*width:\s*100%;/,
    );
  });

  it('wires ScorePane printing to window.print with a toast when unavailable', async () => {
    const { project } = makeProject();
    useStore.setState({
      project,
      editor: { ...useStore.getState().editor, pianoRollMode: 'score' },
    });
    vi.stubGlobal('print', () => {
      throw new Error('printing blocked');
    });

    render(<ScorePane />);
    fireEvent.click(
      await screen.findByRole('button', { name: '楽譜を印刷' }),
    );

    expect(getBridgeSnapshot().toasts.at(-1)).toMatchObject({
      kind: 'error',
      message: expect.stringContaining('印刷'),
    });
  });
});
