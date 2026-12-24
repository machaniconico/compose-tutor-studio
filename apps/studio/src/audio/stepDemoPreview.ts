import type { Project } from '@cts/project-model';
import type { StepDemo } from '@cts/tutorial-engine';
import { useStore } from '../state/store';
import { demoTrack } from '../state/tutorialEdits';
import * as livePreview from './livePreview';
import {
  isProgressionPreviewing, previewChordProgression, stopProgressionPreview, subscribeProgressionPreview,
} from './progressionPreview';
import { DRUM_SOURCE_STOP_SECONDS } from './voiceTiming';

function canAuditionDemo(): boolean {
  const { transport, midiRecordingActive } = useStore.getState();
  return transport.phase === 'stopped' && !midiRecordingActive && livePreview.canPreview();
}

/** Returns an audition-specific cancellation handle, or a reason it could not start. */
export function startDemoPreview(
  project: Project, demo: StepDemo, ended: () => void,
): (() => void) | 'audioUnavailable' | null {
  if (!canAuditionDemo()) return null;

  let active = true;
  let cancelPlayback: () => void;
  const onVisibilityChange = () => {
    if (document.hidden) finish();
  };
  const cancel = () => {
    if (!active) return;
    active = false;
    unsubscribeStore();
    window.removeEventListener('blur', finish);
    document.removeEventListener('visibilitychange', onVisibilityChange);
    cancelPlayback();
  };
  function finish(): void {
    if (!active) return;
    cancel();
    ended();
  }

  if (demo.kind === 'chords') {
    const id = 'tutorial-step';
    if (!previewChordProgression(id, project, demo.symbols)) return null;
    const unsubscribe = subscribeProgressionPreview(activeId => {
      if (activeId !== id) finish();
    });
    cancelPlayback = () => {
      unsubscribe();
      if (isProgressionPreviewing(id)) stopProgressionPreview();
    };
  } else {
    if (demo.kind === 'drumPattern' ? !demo.steps.length : !demo.notes.length) return null;
    if (demo.kind === 'drumPattern' && !livePreview.preparePreview()) return 'audioUnavailable';
    stopProgressionPreview();
    const bpm = Number.isFinite(project.bpm) && project.bpm > 0 ? project.bpm : 120;
    const beatMs = 60_000 / bpm;
    const timers: ReturnType<typeof setTimeout>[] = [];
    let endMs = 0;
    if (demo.kind === 'drumPattern') {
      for (const step of demo.steps) {
        const delayMs = step.stepIndex * (beatMs / 4);
        timers.push(setTimeout(() => {
          if (active) livePreview.previewDrum(step.lane);
        }, delayMs));
        endMs = Math.max(endMs, delayMs + DRUM_SOURCE_STOP_SECONDS[step.lane] * 1000);
      }
    } else {
      const instrument = demoTrack(project, demo.trackRole)?.instrument;
      for (const note of demo.notes) {
        const delayMs = note.startBeat * beatMs;
        const play = () => {
          if (active) livePreview.previewNote(instrument, note.pitch);
        };
        if (delayMs === 0) play();
        else timers.push(setTimeout(play, delayMs));
        endMs = Math.max(endMs, delayMs + livePreview.NOTE_PREVIEW_SECONDS * 1000);
      }
    }
    timers.push(setTimeout(finish, endMs));
    cancelPlayback = () => {
      timers.forEach(clearTimeout);
      livePreview.stopPreview();
    };
  }

  const unsubscribeStore = useStore.subscribe(() => {
    if (!canAuditionDemo()) finish();
  });
  window.addEventListener('blur', finish);
  document.addEventListener('visibilitychange', onVisibilityChange);
  return cancel;
}
