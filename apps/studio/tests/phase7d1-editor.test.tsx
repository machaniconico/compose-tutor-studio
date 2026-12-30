// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { createDefaultProject } from '@cts/project-model';
import { useStore } from '../src/state/store';
import { TrackInspector } from '../src/features/tracklist/TrackInspector';
import { PianoRoll } from '../src/features/pianoRoll/PianoRoll';

const state = useStore.getState;
const initial = state();
const notes = () => state().project.tracks.find(t => t.type === 'instrument')!.clips[0]!.notes!;
const change = (el: HTMLElement, value: string) => fireEvent.change(el, { target: { value } });
function click(label: string, delta = 0, root: HTMLElement = document.querySelector<HTMLElement>('.expression-map, .pr-expression')!) {
  const before = state();
  fireEvent.click(within(root).getByRole('button', { name: label }));
  expect(state().past.length).toBe(before.past.length + delta);
  expect(state().saveState.revision).toBe(before.saveState.revision + delta);
  if (!delta) expect(state().project).toBe(before.project);
}

beforeEach(() => {
  const project = createDefaultProject();
  project.id = initial.project.id;
  const track = project.tracks.find(t => t.type === 'instrument')!;
  const clip = track.clips[0]!;
  clip.notes = ['one','two','three'].map((id,i) => ({
    id, startBeat: i*2, durationBeats: 2, pitch: 60+i, velocity: 80,
    expression: { pressure: i/2, timbre: i/2, pitchBendCents: i },
  }));
  useStore.setState({ project, past: [], future: [], editor: { ...initial.editor, selectedTrackId: track.id,
    selectedClipId: clip.id, selectedNoteIds: ['one','two'] } });
});
afterEach(() => { cleanup(); useStore.setState(initial); });

it('U1 creates, validates, edits, cancels and deletes through the inspector', async () => {
  render(<TrackInspector/>);
  fireEvent.click(screen.getByText('奏法マップ'));
  click('空のマップを作る',1);
  click('奏法を追加');
  click('適用');
  expect(screen.getByRole('alert').textContent).toContain('名前');
  change(screen.getByLabelText('奏法名'),' 短く ');
  change(screen.getByLabelText('略称'),'短');
  change(screen.getByLabelText('長さ倍率'),'0.5');
  click('適用',1);
  click('適用');
  change(screen.getByLabelText('強さ補正'),'0');
  click('適用',1);
  expect(state().project.expressionMaps[0]!.articulations[0]).toMatchObject({ name:'短く', gateRatio:.5, velocityOffset:0 });
  change(screen.getByLabelText('奏法名'),'test');
  click('キャンセル');
  expect((screen.getByLabelText('奏法名') as HTMLInputElement).value).toBe('短く');
  const trigger = screen.getByText('奏法を削除');
  trigger.focus();
  click('奏法を削除');
  click('キャンセル',0,screen.getByRole('dialog'));
  await waitFor(() => expect(document.activeElement).toBe(trigger));
  click('奏法を削除');
  click('奏法を削除',1,screen.getByRole('dialog'));
  await waitFor(() => expect(document.activeElement).toBe(screen.getByText('奏法を追加')));
  click('マップを削除');
  click('マップを削除',1,screen.getByRole('dialog'));
  await waitFor(() => expect(document.activeElement).toBe(screen.getByText('空のマップを作る')));
  act(() => useStore.setState({ midiRecordingActive:true }));
  expect(screen.getByText('基本の奏法で作る').matches(':disabled')).toBe(true);
  act(() => state().selectTrack(state().project.tracks.find(t => t.type === 'drum')!.id));
  expect(screen.queryByText('奏法マップ')).toBeNull();
});

it('U2 applies only touched fields once, distinguishes zero, mixed and clearing', () => {
  const inspector = render(<TrackInspector/>);
  fireEvent.click(screen.getByText('奏法マップ'));
  click('基本の奏法で作る',1);
  inspector.unmount();
  render(<PianoRoll/>);
  fireEvent.click(screen.getByText('ノート表現・奏法'));
  const brightness = () => screen.getByRole('spinbutton',{ name:'明るさ（%）' });
  expect(brightness().getAttribute('placeholder')).toBe('音によって異なります');
  const old = notes();
  change(brightness(),'101');
  expect(brightness().getAttribute('aria-invalid')).toBe('true');
  fireEvent.keyDown(brightness(),{ key:'Delete' });
  fireEvent.keyDown(brightness(),{ key:'Escape' });
  expect(notes()).toBe(old);
  const row = state().project.expressionMaps[0]!.articulations[1]!;
  change(screen.getByLabelText('奏法'),'id:'+row.id);
  change(screen.getByLabelText('明るさ（%） スライダー'),'0');
  expect((brightness() as HTMLInputElement).value).toBe('0');
  click('適用',1);
  for (const i of [0,1]) expect(notes()[i]).toEqual({ ...old[i], articulationId:row.id, expression:{ ...old[i]!.expression, timbre:0 } });
  expect(notes()[2]).toEqual(old[2]);
  expect(screen.getAllByRole('button',{ name:/奏法 短く/ })).toHaveLength(2);
  expect(document.querySelector('.pr__articulation')?.textContent).toBe('短');
  act(() => state().undo());
  expect(notes()).toEqual(old);
  act(() => state().redo());
  act(() => state().selectNotes(['one','two']));
  click('明るさ（%）をクリア');
  click('適用',1);
  expect(notes()[0]!.expression).toEqual({ pressure:0, pitchBendCents:0 });
  click('全表現をクリア');
  change(screen.getByLabelText('奏法'),'');
  click('適用',1);
  expect(notes()[0]).not.toHaveProperty('expression');
  expect(notes()[1]).not.toHaveProperty('articulationId');
});

it('U2 edits without a map and discards an empty draft on selection change', () => {
  render(<PianoRoll/>);
  fireEvent.click(screen.getByText('ノート表現・奏法'));
  expect(screen.getByText(/インスペクターの「奏法マップ」/)).toBeTruthy();
  const pitch = () => screen.getByRole('spinbutton',{ name:'音の高さをずらす（セント）' }) as HTMLInputElement;
  change(pitch(),'2.5');
  change(pitch(),'');
  expect(pitch().getAttribute('aria-invalid')).toBe('true');
  act(() => state().selectNotes(['one']));
  expect(pitch().value).toBe('0');
  change(pitch(),'-1.25');
  click('適用',1);
  expect(notes()[0]!.expression?.pitchBendCents).toBe(-1.25);
  act(() => state().selectNotes([]));
  expect(screen.getByText('編集する音を選んでください。')).toBeTruthy();
});
