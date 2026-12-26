import { describe, expect, it } from 'vitest';
import {
  addTrackToFolder,
  createEmptyProject,
  createTrack,
  createTrackFolder,
  reconcileTrackFolders,
  removeTrackFromFolder,
  setFolderTracksMixFlag,
  toggleTrackFolderCollapsed,
} from '@cts/project-model';
import { computeTrackFreezeKey, TrackFreezeManager } from '../src/audio/trackFreeze';

describe('Phase 2C: Track Folders / Group Stacks & Track Freeze', () => {
  it('creates, collapses, reconciles, and batch mutes/solos track folders while protecting Master', () => {
    const base = createEmptyProject({ clock: () => new Date('2026-01-01T00:00:00.000Z') });
    const t1 = createTrack('Lead 1', 'instrument');
    const t2 = createTrack('Lead 2', 'instrument');
    const master = base.tracks.find((t) => t.type === 'master')!;
    const project = { ...base, tracks: [t1, t2, ...base.tracks] };

    const folder = createTrackFolder(project, 'Leads', [t1.id, master.id]);
    expect(folder).not.toBeNull();
    expect(folder!.trackIds).toEqual([t1.id]); // Master excluded

    const withT2 = addTrackToFolder(project, folder!, t2.id);
    expect(withT2.trackIds).toEqual([t1.id, t2.id]);
    expect(toggleTrackFolderCollapsed(withT2).collapsed).toBe(true);

    const muted = setFolderTracksMixFlag(project, withT2, 'mute', true);
    expect(muted.tracks.find((t) => t.id === t1.id)!.mute).toBe(true);
    expect(muted.tracks.find((t) => t.id === t2.id)!.mute).toBe(true);
    expect(muted.tracks.find((t) => t.id === master.id)!.mute).toBe(false);

    const withoutT2 = removeTrackFromFolder(withT2, t2.id);
    expect(withoutT2.trackIds).toEqual([t1.id]);

    const afterDelete = { ...project, tracks: project.tracks.filter((t) => t.id !== t1.id) };
    expect(reconcileTrackFolders(afterDelete, [withoutT2])).toEqual([]);
  });

  it('freezes, caches, auto-invalidates on track edits, and unfreezes cleanly', async () => {
    const base = createEmptyProject({ clock: () => new Date('2026-01-01T00:00:00.000Z') });
    const track = base.tracks.find((t) => t.type === 'instrument')!;
    const manager = new TrackFreezeManager();
    let renderCount = 0;
    const renderMock = async () => {
      renderCount += 1;
      return {
        sampleRate: 48_000,
        pcmLeft: new Float32Array([0.1, 0.2]),
        pcmRight: new Float32Array([0.1, 0.2]),
      };
    };

    const entry1 = await manager.freezeTrack(base, track.id, renderMock);
    expect(entry1).not.toBeNull();
    expect(manager.isFrozen(base, track.id)).toBe(true);
    // Second freeze with identical project hits cache
    await manager.freezeTrack(base, track.id, renderMock);
    expect(renderCount).toBe(1);

    // Mutating tempo invalidates frozen cache automatically
    const faster = { ...base, tempoMap: [{ id: base.tempoMap[0]!.id, beat: 0, bpm: 140 }] };
    expect(computeTrackFreezeKey(faster, track.id)).not.toBe(entry1!.cacheKey);
    expect(manager.isFrozen(faster, track.id)).toBe(false);

    await manager.freezeTrack(faster, track.id, renderMock);
    expect(renderCount).toBe(2);
    expect(manager.unfreezeTrack(track.id)).toBe(true);
    expect(manager.isFrozen(faster, track.id)).toBe(false);
  });
});

it('includes linked clip content and cutoff Read while ignoring wet controls', () => {
  const p = createEmptyProject();
  const t = p.tracks.find(t => t.type === 'instrument')!;
  const owner = t.clips[0]!;
  owner.notes = [{id:'n',startBeat:0,pitch:60,velocity:80,durationBeats:1}];
  t.clips.push({...owner,id:'copy',aliasOf:owner.id,startBeat:4,notes:[]});
  p.automationLanes.push({id:'cut',target:{trackId:t.id,type:'track-filter-cutoff'},bypassed:false,
    points:[{id:'point',beat:0,value:1,interpolation:'hold'}]});
  const key = () => computeTrackFreezeKey(p,t.id);
  const original = key();
  t.pan = .5;
  t.volume = 0;
  t.mute = true;
  t.solo = true;
  p.vcaGroups.push({id:'v',name:'V',memberTrackIds:[t.id],gain:2,mute:true});
  expect(key()).toBe(original);
  owner.notes[0]!.pitch++;
  const edited = key();
  expect(edited).not.toBe(original);
  p.automationReadState.disabledTrackIds.push(t.id);
  expect(key()).not.toBe(edited);
});
