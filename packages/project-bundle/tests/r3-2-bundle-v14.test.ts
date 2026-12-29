// R3-2: schema v14 の .ctsbundle 受け入れテスト (AC-47〜AC-52)。
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { decodePortableProjectBundle, encodePortableProjectBundle, PortableProjectBundleError } from '../src';

type Json = any;

const FIXTURE = join(import.meta.dirname, '..', 'fixtures', 'main-v10-two-assets.ctsbundle');
const BASE_V14 = join(
  import.meta.dirname, '..', '..', 'project-model', 'tests', 'fixtures', 'r3-2', 'base-v14.json',
);

const fixture = (): Uint8Array => new Uint8Array(readFileSync(FIXTURE));

async function sha256(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes.slice().buffer);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

function parts(bundle: Uint8Array) {
  const view = new DataView(bundle.buffer, bundle.byteOffset, bundle.byteLength);
  const manifestLength = view.getUint32(12, true);
  const projectLength = view.getUint32(16, true);
  const manifestEnd = 32 + manifestLength;
  return {
    header: bundle.slice(0, 32),
    manifest: JSON.parse(new TextDecoder().decode(bundle.subarray(32, manifestEnd))) as Json,
    projectText: new TextDecoder().decode(bundle.subarray(manifestEnd, manifestEnd + projectLength)),
    payloads: bundle.slice(manifestEnd + projectLength),
  };
}

async function withProjectText(bundle: Uint8Array, projectText: string): Promise<Uint8Array> {
  const { header, manifest, payloads } = parts(bundle);
  const projectBytes = new TextEncoder().encode(projectText);
  manifest.project = { byteLength: projectBytes.byteLength, checksumSha256: await sha256(projectBytes) };
  const manifestBytes = new TextEncoder().encode(JSON.stringify(manifest));
  const out = new Uint8Array(32 + manifestBytes.byteLength + projectBytes.byteLength + payloads.byteLength);
  out.set(header, 0);
  out.set(manifestBytes, 32);
  out.set(projectBytes, 32 + manifestBytes.byteLength);
  out.set(payloads, 32 + manifestBytes.byteLength + projectBytes.byteLength);
  const view = new DataView(out.buffer);
  view.setUint32(12, manifestBytes.byteLength, true);
  view.setUint32(16, projectBytes.byteLength, true);
  view.setUint32(24, out.byteLength, true);
  return out;
}

/** The older fixture's canonical v10 text, rewritten as a canonical v11/v12/v13 document. */
function olderText(version: 11 | 12 | 13): string {
  const { id, schemaVersion: _old, ...rest } = JSON.parse(parts(fixture()).projectText) as Json;
  return JSON.stringify({ id, schemaVersion: version, swing: 0, hiHatChoke: false, ...rest });
}

async function fullProject() {
  const clipBytes = new Uint8Array([1, 2, 3, 4]);
  const samplerBytes = new Uint8Array([9, 8, 7]);
  const project = JSON.parse(readFileSync(BASE_V14, 'utf8')) as Json;
  Object.assign(project, { schemaVersion: 16, trackVersions: [], modulationRoutes: [], midiTakeFolders: [], expressionMaps: [], liveLoopGrid: { scenes: [], cells: [], defaultLaunchQuantize: 'bar' } });
  Object.assign(project.audioAssets[0], {
    checksumSha256: await sha256(clipBytes), byteLength: clipBytes.byteLength,
  });
  project.audioAssets.push({
    ...project.audioAssets[0],
    id: 'asset-2',
    originalName: 'sampler.wav',
    checksumSha256: await sha256(samplerBytes),
    byteLength: samplerBytes.byteLength,
  });
  project.tracks[0].sampler = {
    audioAssetId: 'asset-2', rootNote: 60, gain: 0.9, trimStartFrame: 0, trimEndFrame: 48000,
    loop: { enabled: false, startFrame: 0, endFrame: 48000 },
    envelope: { attack: 0.01, decay: 0.12, sustain: 0.75, release: 0.16 },
  };
  project.vcaGroups = [{ id: 'vca-1', name: 'VCA', gain: 0.5, mute: false, memberTrackIds: ['track-inst-a'] }];
  project.sidechains = [{
    id: 'sc-1', targetTrackId: 'track-bus', sourceTrackId: 'track-drum', enabled: true,
    amount: 0.5, attackSeconds: 0.01, releaseSeconds: 0.2,
  }];
  project.trackFreezes = [{ trackId: 'track-drum', contentKeySha256: '0'.repeat(64) }];
  project.automationLanes.push({
    id: 'lane-send', bypassed: false,
    target: { type: 'track-send-level', trackId: 'track-inst-a', sendId: 'send-1' },
    points: [{ id: 'point-s0', beat: 0, value: 1, interpolation: 'linear' }],
  });
  const byChecksum = new Map<string, Uint8Array>([
    [project.audioAssets[0].checksumSha256, clipBytes],
    [project.audioAssets[1].checksumSha256, samplerBytes],
  ]);
  const read = async ({ checksumSha256 }: { checksumSha256: string }) => byChecksum.get(checksumSha256)!;
  return { project, read, samplerBytes };
}

const expectCode = async (bundle: Uint8Array, code: ConstructorParameters<typeof PortableProjectBundleError>[0]) => {
  await expect(decodePortableProjectBundle(bundle)).rejects.toMatchObject(new PortableProjectBundleError(code));
};

describe('R3-2 portable bundle v14', () => {
  it('R3-2-AC-47 round-trips a fully populated v15 bundle including sampler audio', async () => {
    const { project, read, samplerBytes } = await fullProject();
    const bundle = await encodePortableProjectBundle(project, { read });
    expect([...bundle.slice(0, 12)]).toEqual([...fixture().slice(0, 12)]);
    const decoded = await decodePortableProjectBundle(bundle);
    // .ctsbundle v1 は audioAssets を checksumSha256 昇順に正規化する。
    const audioAssets = [...project.audioAssets].sort((a: Json, b: Json) =>
      a.checksumSha256 < b.checksumSha256 ? -1 : 1,
    );
    expect(decoded.project).toEqual({ ...project, audioAssets });
    const samplerPayload = decoded.payloads.find(
      (payload) => payload.checksumSha256 === project.audioAssets[1].checksumSha256,
    );
    expect([...samplerPayload!.bytes]).toEqual([...samplerBytes]);
    const again = await encodePortableProjectBundle(decoded.project, { read });
    expect(Buffer.from(again).equals(Buffer.from(bundle))).toBe(true);
  });

  it('R3-2-AC-48 loads the older v10 fixture as v15 with empty mixer arrays', async () => {
    const decoded = await decodePortableProjectBundle(fixture());
    expect(decoded.project).toMatchObject({
      schemaVersion: 16, vcaGroups: [], sidechains: [], trackFreezes: [], trackVersions: [], modulationRoutes: [], midiTakeFolders: [], expressionMaps: [], liveLoopGrid: { scenes: [], cells: [], defaultLaunchQuantize: 'bar' },
    });
    expect(decoded.payloads).toHaveLength(2);
  });

  it('R3-2-AC-49 accepts canonical v11, v12 and v13 bundles', async () => {
    for (const version of [11, 12, 13] as const) {
      const decoded = await decodePortableProjectBundle(await withProjectText(fixture(), olderText(version)));
      expect(decoded.project).toMatchObject({
        schemaVersion: 16, vcaGroups: [], sidechains: [], trackFreezes: [], trackVersions: [], modulationRoutes: [], midiTakeFolders: [], expressionMaps: [], liveLoopGrid: { scenes: [], cells: [], defaultLaunchQuantize: 'bar' },
      });
    }
  });

  it('R3-2-AC-50 rejects a non-canonical v13 bundle', async () => {
    const spaced = olderText(13).replace(':', ': ');
    await expectCode(await withProjectText(fixture(), spaced), 'non-canonical');
  });

  it('R3-2-AC-51 rejects a v13 bundle that carries a v14 key', async () => {
    const smuggled = JSON.stringify({ ...JSON.parse(olderText(13)), vcaGroups: [] });
    await expectCode(await withProjectText(fixture(), smuggled), 'invalid-project');
  });

  it('R3-2-AC-52 reports a future schema version as unsupported', async () => {
    const { project, read } = await fullProject();
    const bundle = await encodePortableProjectBundle(project, { read });
    const future = JSON.stringify({ ...JSON.parse(parts(bundle).projectText), schemaVersion: 17 });
    await expectCode(await withProjectText(bundle, future), 'unsupported-version');
  });
});
