// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createDefaultProject } from '../src/state/defaultProject';
import { useStore } from '../src/state/store';
import { Term } from '../src/features/common/Term';
import { Arranger } from '../src/features/arranger/Arranger';
import { MixerStrip } from '../src/features/mixer/MixerStrip';

describe('UI visibility and usability polish', () => {
  beforeEach(() => {
    const base = createDefaultProject();
    useStore.setState({
      project: { ...base, id: useStore.getState().project.id },
      past: [],
      future: [],
      audioRecordingOperationId: null,
      projectOperationBusy: false,
      transport: {
        ...useStore.getState().transport,
        phase: 'stopped',
        positionBeat: 0,
        loopEnabled: false,
      },
    });
  });

  afterEach(() => {
    cleanup();
  });

  it('supports tap-to-toggle on Term and non-tabbable hover-only mode', () => {
    render(
      <div>
        <Term id="bpm">BPM</Term>
        <Term id="scale" focusable={false}>スケール</Term>
      </div>,
    );

    const bpm = screen.getByText('BPM');
    expect(bpm.getAttribute('tabindex')).toBe('0');
    fireEvent.click(bpm);
    expect(screen.getByRole('tooltip').textContent).toContain('曲の速さ');

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('tooltip')).toBeNull();

    const scale = screen.getByText('スケール');
    expect(scale.getAttribute('tabindex')).toBeNull();
    fireEvent.mouseEnter(scale);
    expect(screen.getByRole('tooltip').textContent).toContain('スケール');
  });

  it('renders live playhead, playing section highlight, and loop band in Arranger', () => {
    const project = useStore.getState().project;
    const withSections = {
      ...project,
      sections: [
        { id: 'sec_1', name: 'Intro', type: 'intro' as const, startBar: 0, lengthBars: 4 },
        { id: 'sec_2', name: 'Chorus', type: 'chorus' as const, startBar: 4, lengthBars: 4 },
      ],
    };
    useStore.setState({
      project: withSections,
      transport: {
        ...useStore.getState().transport,
        phase: 'playing',
        positionBeat: 18, // bar 4.5 -> inside Chorus (bars 4..8)
        loopEnabled: true,
        loopStartBeat: 16,
        loopEndBeat: 32,
      },
    });

    const { container } = render(<Arranger />);
    expect(container.querySelectorAll('.arranger__playhead.is-playing')).toHaveLength(2);
    expect(container.querySelector('.arranger__loop-band')).not.toBeNull();

    const chorusBtn = screen.getByRole('button', { name: /Chorus/ });
    expect(chorusBtn.className).toContain('is-playing');
  });

  it('resets track volume and pan to defaults on double-click in MixerStrip', () => {
    const track = useStore.getState().project.tracks.find((t) => t.type !== 'master')!;
    useStore.getState().setTrackVolume(track.id, 1.5);
    useStore.getState().setTrackPan(track.id, -0.6);

    render(<MixerStrip />);
    const volumeSlider = screen.getByLabelText(`${track.name} 音量`);
    const panSlider = screen.getByLabelText(`${track.name} パン`);

    fireEvent.doubleClick(volumeSlider);
    fireEvent.doubleClick(panSlider);

    const updated = useStore.getState().project.tracks.find((t) => t.id === track.id)!;
    expect(updated.volume).toBeCloseTo(0.8, 3);
    expect(updated.pan).toBeCloseTo(0, 3);
  });
});
