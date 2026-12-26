import { describe, expect, it } from 'vitest';
import { createEmptyProject, type Track } from '@cts/project-model';
import { computeAudibleTracks } from '../src/audio/graph';
import {
  trackSilenceLabel,
  trackSilenceReason,
} from '../src/features/tracklist/trackAudibility';

function makeTrack(
  id: string,
  type: Track['type'],
  overrides: Partial<Track> = {},
): Track {
  const base = createEmptyProject().tracks[0]!;
  return {
    ...base,
    id,
    name: id,
    type,
    mute: false,
    solo: false,
    ...overrides,
  };
}

describe('trackAudibility', () => {
  it('returns null for normal audible tracks and master', () => {
    const tracks = [
      makeTrack('melody', 'instrument'),
      makeTrack('drums', 'drum'),
      makeTrack('master', 'master', { mute: true }),
    ];
    expect(trackSilenceReason(tracks, tracks[0]!)).toBeNull();
    expect(trackSilenceReason(tracks, tracks[1]!)).toBeNull();
    expect(trackSilenceReason(tracks, tracks[2]!)).toBeNull();
    expect(trackSilenceLabel(null)).toBeNull();
  });

  it('marks muted non-master tracks as muted', () => {
    const tracks = [
      makeTrack('melody', 'instrument', { mute: true }),
      makeTrack('drums', 'drum'),
    ];
    expect(trackSilenceReason(tracks, tracks[0]!)).toBe('muted');
    expect(trackSilenceLabel('muted')).toBe('ミュート中');
    expect(trackSilenceReason(tracks, tracks[1]!)).toBeNull();
  });

  it('marks non-soloed tracks as not-soloed when another unmuted track is soloed', () => {
    const tracks = [
      makeTrack('melody', 'instrument', { solo: true }),
      makeTrack('drums', 'drum'),
      makeTrack('audio', 'audio', { mute: true }),
      makeTrack('master', 'master'),
    ];
    expect(trackSilenceReason(tracks, tracks[0]!)).toBeNull();
    expect(trackSilenceReason(tracks, tracks[1]!)).toBe('not-soloed');
    expect(trackSilenceLabel('not-soloed')).toBe('ソロ対象外');
    expect(trackSilenceReason(tracks, tracks[2]!)).toBe('muted');
    expect(trackSilenceReason(tracks, tracks[3]!)).toBeNull();
  });

  it('matches computeAudibleTracks when a soloed track is also muted', () => {
    const tracks = [
      makeTrack('melody', 'instrument', { solo: true, mute: true }),
      makeTrack('drums', 'drum'),
    ];
    const audible = computeAudibleTracks(tracks);
    for (const track of tracks) {
      const reason = trackSilenceReason(tracks, track);
      expect(reason === null).toBe(audible.has(track.id));
    }
  });
});

it('prioritizes channel then group mute and respects routed solo feeds', () => {
  const solo = makeTrack('solo','bus',{solo:true});
  const feed = makeTrack('feed','instrument');
  const tracks = [solo,feed];
  const groups = new Map([['solo',{id:'g',name:'G',memberTrackIds:['solo'],mute:true,gain:1}]]);
  expect(trackSilenceReason(tracks,{...solo,mute:true},groups)).toBe('muted');
  expect(trackSilenceLabel(trackSilenceReason(tracks,solo,groups))).toBe('音量グループでミュート中');
  expect(trackSilenceReason(tracks,feed,groups)).toBeNull();
  expect(trackSilenceReason(tracks,feed,undefined,new Set(['feed','solo']))).toBeNull();
  expect(computeAudibleTracks(tracks,groups)).toEqual(new Set(['feed']));
});
