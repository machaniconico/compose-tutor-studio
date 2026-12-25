import { describe, expect, it } from 'vitest';
import {
  addAutomationPoint,
  createEmptyProject,
  updateAutomationPoint,
  decodeProject,
  encodeProjectJson,
  evaluateAutomationCurve,
  trimAutomationLane,
} from '../src';

describe('Phase 2A: Automation curve tension & relative Trim', () => {
  it('evaluates linear, convex (curve > 0), and concave (curve < 0) automation segments deterministically', () => {
    expect(evaluateAutomationCurve(0, 1, 0.5, 0)).toBeCloseTo(0.5, 6);
    expect(evaluateAutomationCurve(0, 1, 0.5, 0.5)).toBeGreaterThan(0.5);
    expect(evaluateAutomationCurve(0, 1, 0.5, -0.5)).toBeLessThan(0.5);
    expect(evaluateAutomationCurve(0.2, 0.8, 0, 0.8)).toBeCloseTo(0.2, 6);
    expect(evaluateAutomationCurve(0.2, 0.8, 1, -0.8)).toBeCloseTo(0.8, 6);
  });

  it('trims all points in a lane relatively and clamps to domain bounds, and round-trips curve tension', () => {
    const project = createEmptyProject({ clock: () => new Date('2026-01-01T00:00:00.000Z') });
    const track = project.tracks.find((t) => t.type !== 'master')!;
    const target = { type: 'track-volume' as const, trackId: track.id };
    const r1 = addAutomationPoint(project, { target, beat: 0, value: 0.4, interpolation: 'linear' });
    expect(r1.ok).toBe(true);
    if (!r1.ok) return;
    const r2 = addAutomationPoint(r1.project, { target, beat: 4, value: 1.9, interpolation: 'linear' });
    expect(r2.ok).toBe(true);
    if (!r2.ok) return;

    // Attach curve tension and round-trip encode/decode
    const withCurve = {
      ...r2.project,
      automationLanes: r2.project.automationLanes.map((lane) => ({
        ...lane,
        points: lane.points.map((pt, i) => (i === 0 ? { ...pt, curve: 0.6 } : pt)),
      })),
    };
    const encoded = encodeProjectJson(withCurve);
    expect(encoded.ok).toBe(true);
    if (!encoded.ok) return;
    const decoded = decodeProject(JSON.parse(encoded.json));
    expect(decoded.ok).toBe(true);
    if (!decoded.ok) return;
    expect(decoded.project.automationLanes[0]!.points[0]!.curve).toBeCloseTo(0.6, 6);

    // Relative trim by +0.3: 0.4 -> 0.7, 1.9 -> clamped at 2.0
    const trimmed = trimAutomationLane(decoded.project, target, 0.3);
    expect(trimmed.automationLanes[0]!.points[0]!.value).toBeCloseTo(0.7, 6);
    expect(trimmed.automationLanes[0]!.points[1]!.value).toBeCloseTo(2.0, 6);
  });
});

describe('automation point curve edits', () => {
  const project = createEmptyProject();
  const target = { type: 'track-volume' as const, trackId: project.tracks.find(t => t.type !== 'master')!.id };
  const input = { target, beat: 0, value: 1, interpolation: 'linear' as const, curve: -1 };
  const added = addAutomationPoint(project, input);
  if (!added.ok) throw new Error('curve fixture');

  it('preserves tension during unrelated edits and allows resetting to zero', () => {
    let current = added.project;
    for (const [patch, expected] of [
      [{ beat: 1 }, -1], [{ curve: 1 }, 1], [{ curve: 0 }, 0],
    ] as const) {
      const result = updateAutomationPoint(current, added.laneId, added.pointId!, patch);
      if (!result.ok) throw new Error(result.error.message);
      current = result.project;
      expect(current.automationLanes[0]!.points[0]!.curve).toBe(expected);
    }
    expect(updateAutomationPoint(current, added.laneId, added.pointId!, { curve: 0 }))
      .toMatchObject({ ok: true, changed: false });
  });

  it.each([-1.01, 1.01, NaN, Infinity, -Infinity])('rejects curve %s', curve => {
    const error = { ok: false, error: { code: 'invalid-curve' } };
    expect(addAutomationPoint(project, { ...input, curve })).toMatchObject(error);
    expect(updateAutomationPoint(added.project, added.laneId, added.pointId!, { curve }))
      .toMatchObject(error);
  });
});
