// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MixerStrip } from '../src/features/mixer/MixerStrip';
import { createDefaultProject } from '../src/state/defaultProject';
import { useStore } from '../src/state/store';

describe('MixerStrip channel preset UI', () => {
  beforeEach(() => {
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
  });

  it('applies a beginner channel preset from the select menu and shows its description', () => {
    render(<MixerStrip />);
    const presetSelects = screen.getAllByLabelText(/音づくりプリセット$/);
    expect(presetSelects.length).toBeGreaterThan(0);

    const firstSelect = presetSelects[0] as HTMLSelectElement;
    fireEvent.change(firstSelect, { target: { value: 'warm-piano' } });

    expect(firstSelect.value).toBe('warm-piano');
    expect(
      screen.getByText('高域の角を少し丸め、自然な広がりと奥行きを足します。'),
    ).toBeDefined();

    // Resetting clears the effects and hides the preset description.
    fireEvent.change(firstSelect, { target: { value: 'flat-reset' } });
    expect(firstSelect.value).toBe('');
    expect(
      screen.queryByText('高域の角を少し丸め、自然な広がりと奥行きを足します。'),
    ).toBeNull();
  });
});
