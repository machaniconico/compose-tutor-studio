// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getLessonById } from '@cts/tutorial-engine';
import { createDefaultProject } from '../src/state/defaultProject';
import { analyzeProjectForCoaching } from '../src/state/coach';
import { useStore } from '../src/state/store';
import { __resetBridgeForTest, getActiveLessonId } from '../src/state/tutorialBridge';
import { AssistantPanel } from '../src/features/assistant/AssistantPanel';

describe('coach suggestion -> tutorial lesson link', () => {
  beforeEach(() => {
    __resetBridgeForTest();
    useStore.setState({
      project: { ...createDefaultProject(), id: useStore.getState().project.id },
      past: [],
      future: [],
      audioRecordingOperationId: null,
      projectOperationBusy: false,
    });
  });

  afterEach(() => {
    cleanup();
    __resetBridgeForTest();
  });

  it('maps every emitted coach lessonLink to a valid lesson in tutorial-engine', () => {
    const base = createDefaultProject();
    const scenarios = [
      { ...base, chordTrack: [] },
      {
        ...base,
        chordTrack: base.chordTrack.slice(0, 1),
      },
      base,
    ];

    let checkedLinks = 0;
    for (const scenario of scenarios) {
      const suggestions = analyzeProjectForCoaching(scenario);
      for (const suggestion of suggestions) {
        if (!suggestion.lessonLink) continue;
        const lesson = getLessonById(suggestion.lessonLink.lessonId);
        expect(lesson, `missing lesson ${suggestion.lessonLink.lessonId} for ${suggestion.id}`).toBeDefined();
        expect(suggestion.lessonLink.label.length).toBeGreaterThan(0);
        checkedLinks += 1;
      }
    }
    expect(checkedLinks).toBeGreaterThan(0);
  });

  it('starts the linked lesson and invokes onOpenLesson when clicking a coach lesson button', () => {
    const emptyChordProject = {
      ...createDefaultProject(),
      id: useStore.getState().project.id,
      chordTrack: [],
    };
    useStore.setState({ project: emptyChordProject });

    const onOpenLesson = vi.fn();
    render(<AssistantPanel onOpenLesson={onOpenLesson} />);

    const lessonBtn = screen.getByRole('button', { name: 'レッスンでコード進行を学ぶ' });
    fireEvent.click(lessonBtn);

    expect(getActiveLessonId()).toBe('compose-1');
    expect(onOpenLesson).toHaveBeenCalledWith('compose-1');
  });
});
