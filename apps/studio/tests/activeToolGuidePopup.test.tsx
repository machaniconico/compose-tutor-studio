// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { ActiveToolGuidePopup } from '../src/features/common/ActiveToolGuidePopup';
import { StatusHintBar } from '../src/features/common/StatusHintBar';
import { clearAssistantHandoff, peekAssistantHandoff } from '../src/state/assistantHandoff';
import { createStudioStore, useStore } from '../src/state/store';
import { parseUiPreferences, resetUiPreferencesForTests, setUiPreferences } from '../src/state/uiPreferences';

const initial = useStore.getState();
const button = (name: string) => screen.getByRole('button', { name });

afterEach(() => {
  cleanup();
  useStore.setState(initial);
  clearAssistantHandoff();
  localStorage.clear();
  resetUiPreferencesForTests();
});

it('persists only the tool preference and safely restores the legacy key', () => {
  localStorage.setItem('cts.pianoRollTool', 'invalid');
  expect(createStudioStore().getState().editor.pianoRollTool).toBe('smart');
  initial.setPianoRollTool('select');
  expect(createStudioStore().getState().editor.pianoRollTool).toBe('select');
  expect(useStore.getState().project).toBe(initial.project);
});

it('closes until a different guide appears and leaves editor focus alone', () => {
  render(<><input /><ActiveToolGuidePopup onOpenAssistant={vi.fn()} /></>);
  fireEvent.click(button('操作ガイドを閉じる'));
  const input = screen.getByRole('textbox');
  input.focus();
  act(() => initial.toggleScaleSnap());
  expect(screen.queryByText('いまのツール')).toBeNull();
  act(() => initial.setPianoRollTool('pencil'));
  expect(screen.getByText('鉛筆')).toBeTruthy();
  expect(document.activeElement).toBe(input);
  act(() => initial.setPianoRollTool('smart'));
  expect(screen.getByText('スマート')).toBeTruthy();
});

it('defaults on, persists OFF across unrelated changes and reopens via status', () => {
  expect(parseUiPreferences('{"toolGuidePopup":"false"}').toolGuidePopup).toBeUndefined();
  render(<><StatusHintBar /><ActiveToolGuidePopup onOpenAssistant={vi.fn()} /></>);
  const toggle = button('操作ガイド');
  expect(toggle.getAttribute('aria-pressed')).toBe('true');
  fireEvent.click(button('ガイドOFF'));
  act(() => setUiPreferences({ theme: 'light' }));
  expect(parseUiPreferences(localStorage.getItem('cts.uiPrefs')).toolGuidePopup).toBe(false);
  expect(toggle.getAttribute('aria-pressed')).toBe('false');
  expect(screen.queryByText('つぎの一歩')).toBeNull();
  fireEvent.click(toggle);
  expect(screen.getByText('つぎの一歩')).toBeTruthy();
});

it('moves to the drum editor once and hands off a question without sending', () => {
  const open = vi.fn();
  render(<ActiveToolGuidePopup onOpenAssistant={open} />);
  fireEvent.click(button('ドラムを開く'));
  expect(useStore.getState().editor.activeView).toBe('drums');
  expect(screen.queryByText('ドラムを開く')).toBeNull();
  fireEvent.click(button('AIアドバイザーに相談'));
  expect(open).toHaveBeenCalledOnce();
  expect(peekAssistantHandoff()).toMatchObject({ kind: 'llm-coach', question: expect.stringContaining('ドラム') });
});

it('offers accompaniment first, then opens the melody clip in roll mode with snap', () => {
  const project = structuredClone(initial.project);
  project.tracks.find(t => t.type === 'drum')!.clips[0]!.drumEvents = [
    { id: 'hit', lane: 'kick', stepIndex: 0, velocity: 90 },
  ];
  useStore.setState({ project, editor: { ...initial.editor, activeView: 'drums', pianoRollMode: 'score' } });
  const open = vi.fn();
  render(<ActiveToolGuidePopup onOpenAssistant={open} />);
  fireEvent.click(button('自動伴奏を開く'));
  expect(open).toHaveBeenCalledOnce();
  expect(peekAssistantHandoff()?.kind).toBe('auto-accompaniment');
  const next = structuredClone(project);
  next.tracks.find(t => t.role === 'learning.bass')!.clips[0]!.notes = [
    { id: 'bass', pitch: 40, startBeat: 0, durationBeats: 1, velocity: 90 },
  ];
  act(() => useStore.setState({ project: next }));
  fireEvent.click(button('ピアノロールを開く'));
  const melody = next.tracks.find(t => t.role === 'learning.melody')!;
  expect(useStore.getState().editor).toMatchObject({
    activeView: 'pianoRoll', pianoRollMode: 'roll', scaleSnap: true,
    selectedTrackId: melody.id, selectedClipId: melody.clips[0]!.id,
  });
});
