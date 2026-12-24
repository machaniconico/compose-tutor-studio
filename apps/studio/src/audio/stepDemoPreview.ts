import type { Project } from '@cts/project-model';
import type { StepDemo } from '@cts/tutorial-engine';
import { useStore } from '../state/store';
import { demoTrack } from '../state/tutorialEdits';
import * as livePreview from './livePreview';
import {
  isProgressionPreviewing, previewChordProgression, stopProgressionPreview, subscribeProgressionPreview,
} from './progressionPreview';

function canAuditionDemo(): boolean {
  const { transport, midiRecordingActive } = useStore.getState();
  return transport.phase === 'stopped' && !midiRecordingActive && livePreview.canPreview();
}

/** Returns the cancellation handle for this audition only. */
export function startDemoPreview(project: Project, demo: StepDemo, ended: () => void) {
  if (demo.kind === 'drumPattern' || !canAuditionDemo()) return null;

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
    if (!demo.notes.length) return null;
    stopProgressionPreview();
    const instrument = demoTrack(project, demo.trackRole)?.instrument;
    const bpm = Number.isFinite(project.bpm) && project.bpm > 0 ? project.bpm : 120;
    const beatMs = 60_000 / bpm;
    const timers: ReturnType<typeof setTimeout>[] = [];
    for (const note of demo.notes) {
      const play = () => {
        if (active) livePreview.previewNote(instrument, note.pitch);
      };
      if (note.startBeat === 0) play();
      else timers.push(setTimeout(play, note.startBeat * beatMs));
    }
    const last = Math.max(...demo.notes.map(n => n.startBeat));
    timers.push(setTimeout(finish, last * beatMs + livePreview.NOTE_PREVIEW_SECONDS * 1000));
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
