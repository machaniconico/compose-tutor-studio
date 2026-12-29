import { expect, it } from 'vitest';
import { createDefaultProject } from '@cts/project-model';
import { localHarness, openProject } from './acceptance/r3-1-orphan-audio-gc-helpers';

it('saves and reloads loop metadata through the active head and restores exact history', async () => {
  const { store, repository } = await localHarness();
  const project = createDefaultProject();
  project.liveLoopGrid.scenes.push({ id: 'intro', name: 'Intro', launchQuantize: 'beat' });
  await openProject(store, project);
  const initial = store.getState();
  expect(initial.applyProjectChange(p => ({ ...p, title: 'New title' }))).toBe(true);
  const edited = store.getState().project;
  expect(await store.getState().saveToLocalStorage()).toBe(true);
  const loaded = await repository.load(project.id);
  expect(loaded).toMatchObject({ ok: true, value: { project: edited } });
  const stale = await repository.save({
    project, revision: initial.saveState.revision + 1,
    activationId: 'other-activation', writeId: 'stale-write', expectedHeadVersion: null,
  });
  expect(stale).toMatchObject({ ok: false, error: { code: 'conflict' } });
  store.getState().undo();
  expect(store.getState().project).toEqual(initial.project);
  store.getState().redo();
  expect(store.getState().project).toEqual(edited);
  await store.getState().flushPendingSave();
  expect(await repository.load(project.id)).toMatchObject({ ok: true, value: { project: edited } });
});
