import { describe, expect, it } from 'vitest';
import { createDefaultProject, decodeProject, type Project } from '../src';

/** 音源と、効果 1 つを持つ現行版の曲。params だけを差し替えて使う。 */
function songWith(target: 'instrument' | 'effect', params: unknown): unknown {
  const project: Project = createDefaultProject();
  const track = project.tracks.find(({ type }) => type === 'instrument')!;
  return {
    ...project,
    tracks: project.tracks.map((item) => item.id !== track.id ? item : target === 'instrument'
      ? { ...item, instrument: { type: 'synth', preset: 'soft-keys', params } }
      : { ...item, effects: [{ id: 'guard-effect', type: 'reverb', enabled: true, params }] }),
  };
}

describe.each(['instrument', 'effect'] as const)('%s params reject accessors without running them', (target) => {
  it('accepts plain numeric data', () => {
    const decoded = decodeProject(songWith(target, { mix: 0.5 }));
    expect(decoded.ok, JSON.stringify(decoded).slice(0, 500)).toBe(true);
  });

  it('never runs a getter', () => {
    let reads = 0;
    const decoded = decodeProject(songWith(target, { get gain() { reads++; return 1; } }));
    expect(decoded.ok).toBe(false);
    expect(reads).toBe(0);
    if (decoded.ok) return;
    expect(decoded.error.issues).toContainEqual({
      path: expect.stringMatching(/\.params\.gain$/),
      code: 'invalid-type',
      message: 'accessor properties are not allowed',
    });
  });

  it('reports a throwing getter and a setter-only property as issues', () => {
    const throwing = decodeProject(songWith(target, { get gain() { throw new Error('getter ran'); } }));
    expect(throwing).toMatchObject({ ok: false, error: { code: 'invalid-project' } });
    const setter = decodeProject(songWith(target, { set gain(_value: number) { /* 何もしない */ } }));
    expect(setter).toMatchObject({ ok: false, error: { code: 'invalid-project' } });
    if (!setter.ok) expect(setter.error.issues[0]?.message).toBe('accessor properties are not allowed');
  });
});
