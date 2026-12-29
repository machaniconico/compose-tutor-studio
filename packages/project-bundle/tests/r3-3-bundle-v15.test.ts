import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { expect, it, vi } from 'vitest';
import { decodePortableProjectBundle, encodePortableProjectBundle, PortableProjectBundleError } from '../src';
import {
  INST, ROOT_KEYS, expectedV15, fixture, meaningfulV15, midiClip, note, sampler,
  snapshotAudio, track, type Wire,
} from '../../project-model/tests/acceptance/r3-3-fixtures';
function currentProject({ tracks, chordTrack, sections, createdAt, updatedAt, ...fields }: Wire): Wire {
  return { ...fields, schemaVersion: 16, midiTakeFolders: [], expressionMaps: [], liveLoopGrid: { scenes: [], cells: [], defaultLaunchQuantize: 'bar' },
    tracks, chordTrack, sections, createdAt, updatedAt };
}


const SHA = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const bytes = (value: string) => Buffer.from(value, 'utf8');
const LEGACY = readFileSync(new URL('../fixtures/main-v10-two-assets.ctsbundle', import.meta.url));
const limit = 16_777_216;

type Descriptor = { checksumSha256: string; byteLength: number };

function unpack(bundle: Uint8Array) {
  const b = Buffer.from(bundle);
  const manifestEnd = 32 + b.readUInt32LE(12);
  const projectEnd = manifestEnd + b.readUInt32LE(16);
  return {
    manifest: JSON.parse(b.subarray(32, manifestEnd).toString('utf8')) as { assets: Descriptor[] },
    text: b.subarray(manifestEnd, projectEnd).toString('utf8'),
    payload: b.subarray(projectEnd),
  };
}

function pack(text: string, assets: Descriptor[], payload: Uint8Array): Uint8Array {
  const value = bytes(text);
  const manifest = bytes(JSON.stringify({
    format: 'ctsbundle', version: 1,
    project: { byteLength: value.length, checksumSha256: SHA(value) }, assets,
  }));
  const header = Buffer.alloc(32);
  header.write('CTSBNDL1', 'ascii');
  header.writeUInt32LE(1, 8);
  header.writeUInt32LE(manifest.length, 12);
  header.writeUInt32LE(value.length, 16);
  header.writeUInt32LE(assets.length, 20);
  header.writeBigUInt64LE(BigInt(32 + manifest.length + value.length + payload.length), 24);
  return Buffer.concat([header, manifest, value, payload]);
}

function legacyProject(version: number): Wire {
  if (version === 14) {
    const p = fixture('r3-2/base-v14.json');
    p.vcaGroups = [{ id: 'vca-1', name: 'VCA', gain: 0.5, mute: false, memberTrackIds: [INST] }];
    p.sidechains = [{
      id: 'sc-1', targetTrackId: INST, sourceTrackId: 'track-drum', enabled: true,
      amount: 0.5, attackSeconds: 0.01, releaseSeconds: 0.2,
    }];
    p.trackFreezes = [{ trackId: 'track-drum', contentKeySha256: '0'.repeat(64) }];
    const lead = track(p, INST);
    const { effects, ...beforeEffects } = lead;
    p.tracks[0] = { ...beforeEffects, sampler: sampler('asset-1'), effects };
    p.automationLanes.push({ id: 'v14-send', bypassed: false, target: {
      type: 'track-send-level', trackId: INST, sendId: 'send-1',
    }, points: [] });
    p.audioAssets[0].checksumSha256 = SHA(sample);
    p.audioAssets[0].byteLength = sample.length;
    return p;
  }
  const legacy = JSON.parse(unpack(LEGACY).text);
  return Object.fromEntries(ROOT_KEYS.filter(key =>
    Object.hasOwn(legacy, key) || (version > 10 && (key === 'swing' || key === 'hiHatChoke')),
  ).map(key => [key, key === 'schemaVersion' ? version : key === 'swing' ? 0 : key === 'hiHatChoke' ? false : legacy[key]]));
}

const sample = Uint8Array.of(1, 3, 5);
const snapshotSample = Uint8Array.of(2, 4, 6);
const piecesFor = (version: number) => version < 14 ? unpack(LEGACY) : ({
  manifest: { assets: [{ checksumSha256: SHA(sample), byteLength: sample.length }] },
  payload: sample,
});

function currentBundleProject(): Wire {
  const p: Wire = currentProject(meaningfulV15(legacyProject(14)));
  p.audioAssets[1].checksumSha256 = SHA(snapshotSample);
  p.audioAssets[1].byteLength = snapshotSample.length;
  p.audioAssets.push({ ...p.audioAssets[1], id: 'snapshot-asset-copy' });
  p.audioAssets.sort((a: Wire, b: Wire) => a.checksumSha256.localeCompare(b.checksumSha256) || a.id.localeCompare(b.id));
  return p;
}

function snapshotPieces() {
  const files = new Map([[SHA(sample), sample], [SHA(snapshotSample), snapshotSample]]);
  const sorted = [...files].sort(([a], [b]) => a.localeCompare(b));
  return {
    assets: sorted.map(([checksumSha256, value]) => ({ checksumSha256, byteLength: value.length })),
    payload: Buffer.concat(sorted.map(([, value]) => value)),
    read: vi.fn(async ({ checksumSha256 }: { checksumSha256: string }) => {
      const value = files.get(checksumSha256);
      if (!value) throw new Error(`unexpected asset ${checksumSha256}`);
      return value;
    }),
  };
}

async function rejects(bundle: Uint8Array, code: ConstructorParameters<typeof PortableProjectBundleError>[0]) {
  await expect(decodePortableProjectBundle(bundle)).rejects.toMatchObject(new PortableProjectBundleError(code));
}

it('bundle_v1_roundtrips_all_v15_fields_and_snapshot_only_assets', async () => {
  const project = currentBundleProject();
  const { assets, read, payload } = snapshotPieces();
  const bundle = await encodePortableProjectBundle(project, { read });
  expect(Buffer.from(bundle.subarray(0, 8)).toString('ascii')).toBe('CTSBNDL1');
  expect(Buffer.from(bundle).readUInt32LE(8)).toBe(1);
  const unpacked = unpack(bundle);
  expect(unpacked.manifest.assets).toEqual(assets);
  expect(unpacked.payload).toEqual(payload);
  expect(read).toHaveBeenCalledTimes(2);
  const decoded = await decodePortableProjectBundle(bundle);
  expect(decoded.project).toEqual(project);
  expect(decoded.project.audioAssets.map(asset => asset.id)).toEqual(project.audioAssets.map((asset: Wire) => asset.id));
  const roundtrip = await encodePortableProjectBundle(decoded.project, { read });
  expect(Buffer.from(roundtrip).equals(Buffer.from(bundle))).toBe(true);
});

it('bundle_reads_canonical_v10_through_v14', async () => {
  for (const version of [10, 11, 12, 13, 14]) {
    const legacy = legacyProject(version);
    const { manifest, payload } = piecesFor(version);
    const decoded = await decodePortableProjectBundle(pack(JSON.stringify(legacy), manifest.assets, payload));
    const defaults = version === 14 ? {} : { vcaGroups: [], sidechains: [], trackFreezes: [] };
    const swing = version === 10 ? { swing: 0, hiHatChoke: false } : {};
    expect(decoded.project, `schema ${version}`).toEqual(currentProject(expectedV15({ ...legacy, ...defaults, ...swing })));
    expect(Buffer.concat(decoded.payloads.map(p => p.bytes))).toEqual(Buffer.from(payload));
  }
  const legacy = legacyProject(14);
  track(legacy, INST).clips[0].automationLanes = [];
  const { manifest, payload } = piecesFor(14);
  await rejects(pack(JSON.stringify(legacy), manifest.assets, payload), 'invalid-project');
});

function projectWithByteLength(): Wire {
  const project = legacyProject(14);
  const clips = track(project, INST).clips;
  // Measure the UTF-8 overhead of each fixture object as it is appended.
  let remaining = limit - Buffer.byteLength(JSON.stringify(project));
  for (let i = 0; remaining > 4096; i += 1) {
    const clip = midiClip(`size-clip-${i}`);
    clips.push(clip);
    remaining -= 1 + Buffer.byteLength(JSON.stringify(clip));
    for (let j = 0; j < 250 && remaining > 4096; j += 1) {
      const event = note(`size-note-${i}-${j}-界`);
      const overhead = (j ? 1 : 0) + Buffer.byteLength(JSON.stringify(event));
      const pad = Math.min(4096 - event.id.length, remaining - overhead);
      event.id += 'x'.repeat(pad);
      clip.notes.push(event);
      remaining -= overhead + pad;
    }
  }
  if (remaining > 0) {
    const last = clips.at(-1).notes.at(-1);
    // A full last ID can be shortened to donate room for a final note.
    if (remaining > 4096 - last.id.length) {
      last.id = last.id.slice(0, -100);
      remaining += 100;
      const extra = note('size-final');
      extra.id += 'x'.repeat(remaining - 1 - Buffer.byteLength(JSON.stringify(extra)));
      clips.at(-1).notes.push(extra);
    } else {
      last.id += 'x'.repeat(remaining);
    }
  }
  return project;
}

it('bundle_uses_source_byte_limit_before_legacy_expansion', async () => {
  const p = projectWithByteLength();
  const text = JSON.stringify(p);
  expect(bytes(text).length).toBe(16_777_216);
  expect(text.length).toBeLessThan(16_777_216);
  const { manifest, payload } = piecesFor(14);
  const result = await decodePortableProjectBundle(pack(text, manifest.assets, payload));
  expect(result.project).toMatchObject({ schemaVersion: 16, trackVersions: [], modulationRoutes: [], midiTakeFolders: [], expressionMaps: [], liveLoopGrid: { scenes: [], cells: [], defaultLaunchQuantize: 'bar' } });
  await expect(encodePortableProjectBundle(result.project, { read: async () => sample }))
    .rejects.toMatchObject(new PortableProjectBundleError('too-large'));
  await rejects(pack(text.replace('R3-2 Base', 'R3-2 Base!'), manifest.assets, payload), 'too-large');
}, 30_000);

it('bundle_distinguishes_noncanonical_invalid_and_future_project', async () => {
  for (const version of [10, 11, 12, 13, 14, 15]) {
    const p = version === 15 ? expectedV15(legacyProject(14)) : legacyProject(version);
    const { manifest, payload } = piecesFor(version);
    const canonical = JSON.stringify(p);
    expect((await decodePortableProjectBundle(pack(canonical, manifest.assets, payload))).project.schemaVersion).toBe(16);
    const { id, ...remaining } = p;
    for (const bad of [canonical.replace(':', ': '), JSON.stringify({ ...remaining, id }),
      canonical.replace('"volume":1,', '"volume":1.0,'), '\uFEFF' + canonical]) {
      expect(bad).not.toBe(canonical);
      await rejects(pack(bad, manifest.assets, payload), 'non-canonical');
    }
    if (version < 15) {
      for (const key of ['trackVersions', 'modulationRoutes']) {
        await rejects(pack(JSON.stringify({ ...p, [key]: [] }), manifest.assets, payload), 'invalid-project');
      }
      p.tracks[0].clips[0].automationLanes = [];
    } else {
      p.modulationRoutes = [{ id: 'dangling', source: {
        type: 'lfo', waveform: 'sine', rateHz: 1, depth: 0, bipolar: false, phase: 0, enabled: false,
      }, target: { type: 'track-volume', trackId: 'missing' } }];
    }
    await rejects(pack(JSON.stringify(p), manifest.assets, payload), 'invalid-project');
  }
  const { manifest, payload } = piecesFor(14);
  await rejects(pack(JSON.stringify({ ...expectedV15(legacyProject(14)), schemaVersion: 17 }), manifest.assets, payload), 'unsupported-version');
});

it('bundle_validates_snapshot_payloads_before_adoption', async () => {
  const project = currentBundleProject();
  const { assets, payload } = snapshotPieces();
  const dangling = structuredClone(project);
  snapshotAudio(dangling).audioAssetId = 'missing';
  const unresolved = structuredClone(project);
  const index = unresolved.audioAssets.findIndex((a: Wire) => a.id === 'snapshot-asset');
  unresolved.audioAssets[index] = { id: 'snapshot-asset', availability: 'unresolved', reason: 'missing-reference' };
  Object.assign(snapshotAudio(unresolved), { sourceStartFrame: 0, sourceFrameCount: 0, fadeInFrames: 0, fadeOutFrames: 0 });
  const corrupt = Uint8Array.from(payload);
  corrupt[0] = corrupt[0]! ^ 1;
  const onlyWork = assets.filter(a => a.checksumSha256 === SHA(sample));
  await rejects(pack(JSON.stringify(dangling), assets, payload), 'invalid-project');
  await rejects(pack(JSON.stringify(unresolved), assets, payload), 'unresolved-asset');
  await rejects(pack(JSON.stringify(project), onlyWork, sample), 'invalid-manifest');
  await rejects(pack(JSON.stringify(project), assets, corrupt), 'checksum-mismatch');
  const decoded = await decodePortableProjectBundle(pack(JSON.stringify(project), assets, payload));
  expect(decoded.project).toEqual(project);
  expect(decoded.payloads.map(entry => entry.checksumSha256)).toEqual(assets.map(asset => asset.checksumSha256));
});
