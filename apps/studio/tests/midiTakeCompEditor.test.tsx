// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { createDrumClip, createMidiClip, createEmptyProject } from '@cts/project-model';
import { TakeCompEditor } from '../src/features/comping/TakeCompEditor';
import { useStore } from '../src/state/store';
import * as edit from '../src/state/v16EditorActions';

const state = useStore.getState;
const button = (name: string) => screen.getByRole('button', { name });
const click = (name: string) => fireEvent.click(button(name));
const history = () => [state().past.length, state().saveState.revision, state().future.length];
const folder = () => state().project.midiTakeFolders[0]!;
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

function setup(drums = false) {
  const project = createEmptyProject({ lengthBars:1 });
  project.id = state().project.id;
  const track = project.tracks[drums ? 3 : 2]!;
  const create = drums ? createDrumClip : createMidiClip;
  const first = create(track.id, 0, 4);
  const second = create(track.id, 0, 4);
  const extra = create(track.id, 0, 4);
  if (drums) first.drumEvents = [{ id:'kick', lane:'kick', stepIndex:0, velocity:80 }];
  else first.notes = [{ id:'held', startBeat:0, durationBeats:4, pitch:64, velocity:90 }];
  track.clips = [first, second, extra];
  useStore.setState({ project, past: [], future: [] });
  state().selectClip(first.id);
  const result = edit.groupMidiClipsIntoTakeFolder({ clipIds: [first.id, second.id], preferredClipId: first.id });
  expect(result).toMatchObject({ ok:true, changed:true });
  return { first, extra, track };
}

it.each([false,true])('U1/U3 restores the exact source, output and row for each step (drums %s)', drums => {
  const { first, extra } = setup(drums);
  const folderId = folder().id;
  const revision = state().saveState.revision;
  state().undo();
  expect(state().editor.selectedClipId).toBe(first.id);
  state().redo();
  expect(state().editor.selectedMidiTakeFolderId).toBe(folderId);
  state().selectClip(extra.id);
  expect(state().editor.selectedMidiTakeFolderId).toBeNull();
  edit.addMidiClipToTakeFolder({ folderId, clipId: extra.id });
  const takeId = folder().takes[2]!.id;
  edit.selectMidiTake({ folderId, takeId });
  edit.duplicateMidiTake({ folderId, takeId });
  const copy = folder().takes[3]!.id;
  edit.deleteUnusedMidiTake({ folderId, takeId: copy });
  expect(state().editor.midiFocus?.takeId).toBe(takeId);
  const before = folder();
  edit.flattenMidiTakeFolder({ folderId });
  expect(history()).toEqual([6, revision + 7, 0]);
  const output = state().editor.selectedClipId;
  expect(output).toBeTruthy();
  state().undo();
  expect(folder()).toEqual(before);
  state().undo();
  expect(state().editor.midiFocus?.takeId).toBe(copy);
  state().redo();
  state().redo();
  expect(state().editor.selectedClipId).toBe(output);
  state().undo();
  edit.deleteMidiTakeFolder({ folderId });
  expect(folder()).toBeUndefined();
  state().undo();
  expect(folder()).toEqual(before);
});

it('U2/U3 keeps drafts, invalid edits, cancellation and no-ops out of history and restores focus', () => {
  setup();
  render(<TakeCompEditor />);
  const finish = screen.getByRole('group', { name:'仕上がり' });
  expect(document.activeElement).toBe(finish);
  const initial = history();
  click('このテイクを全部使う');
  expect(history()).toEqual(initial);
  const second = screen.getByRole('button', { name:/テイク 2.*未採用.*音なし/ });
  fireEvent.click(second);
  const end = screen.getByLabelText('終了（拍）');
  fireEvent.change(end, { target:{ value:'0.0001' } });
  click('選んだ範囲で使う');
  expect(end.getAttribute('aria-invalid')).toBe('true');
  expect(screen.getByRole('alert').textContent).toContain('切り替え位置が近すぎます');
  fireEvent.keyDown(end, { key:'Escape' });
  expect(history()).toEqual(initial);
  fireEvent.change(end, { target:{ value:'1.125' } });
  click('選んだ範囲で使う');
  expect(folder().compSegments[0]?.lengthBeats).toBe(1.125);
  expect(document.activeElement).toBe(second);
  expect(state().past).toHaveLength(2);
  act(() => state().undo());
  const undone = history();
  vi.spyOn(HTMLElement.prototype, "getClientRects").mockReturnValue([new DOMRect()] as unknown as DOMRectList);
  click('テイクフォルダを削除');
  expect(document.activeElement).toBe(button('キャンセル'));
  fireEvent.keyDown(document, { key:'Escape' });
  expect(history()).toEqual(undone);
  click('通常のクリップに戻す');
  act(() => state().applyProjectChange(p => ({ ...p, title:'変更' })));
  expect(screen.getByRole('alert').textContent).toBe(edit.staleMidiEdit);
  expect(button('クリップに戻す').hasAttribute('disabled')).toBe(true);
  click('キャンセル');
  act(() => state().undo());
  expect(state().editor.midiFocus).toBeUndefined();
});

it('U3 blocks recording, transactions, stale selections and re-entrant commits without consuming redo', () => {
  setup();
  const input = { folderId:folder().id, takeId:folder().takes[0]!.id };
  edit.duplicateMidiTake(input);
  state().undo();
  const initial = history();
  const snapshot = { project:state().project, activation:state().saveState.activationId };
  useStore.setState({ midiRecordingActive:true });
  const view = render(<TakeCompEditor />);
  expect(screen.getByText(/録音を終えると/)).toBeTruthy();
  expect(edit.duplicateMidiTake(input)).toMatchObject({ code:'operation-busy' });
  view.unmount();
  useStore.setState({ midiRecordingActive:false });
  const token = {};
  expect(state().beginProjectTransaction(token)).toBe(true);
  expect(edit.duplicateMidiTake(input)).toMatchObject({ code:"operation-busy" });
  state().cancelProjectTransaction(token);
  expect(edit.duplicateMidiTake(input, { ...snapshot, activation:'stale' })).toMatchObject({ code:'commit-rejected' });
  expect(edit.duplicateMidiTake(input, snapshot, { idFactory:kind => {
    state().selectTakeFolder(null);
    return kind + '-new';
  } })).toMatchObject({ code:'commit-rejected' });
  expect(history()).toEqual(initial);
  expect(state().project).toBe(snapshot.project);
});

it.each(['pointercancel', 'lostpointercapture'])('discards a preview on %s even if pointerup follows', type => {
  setup();
  const { container } = render(<TakeCompEditor />);
  const lane = container.querySelectorAll<HTMLElement>('.take-comp__take-lane')[1]!;
  lane.setPointerCapture = vi.fn();
  vi.spyOn(lane, 'getBoundingClientRect').mockReturnValue(new DOMRect(0,0,400,44));
  const initial = history();
  fireEvent.pointerDown(lane, { pointerId:1, button:0, clientX:300 });
  fireEvent.pointerMove(lane, { pointerId:1, clientX:100 });
  expect(container.querySelector('.take-comp__drag-preview')).toBeTruthy();
  fireEvent(lane, new PointerEvent(type, { pointerId:1, bubbles:true }));
  fireEvent.pointerUp(lane, { pointerId:1, clientX:100 });
  expect(container.querySelector('.take-comp__drag-preview')).toBeNull();
  expect(history()).toEqual(initial);
});
