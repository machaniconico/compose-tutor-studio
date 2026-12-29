import { expect, test, type Download, type Page } from '@playwright/test';
import { createEmptyProject, CURRENT_SCHEMA_VERSION, type Project } from '@cts/project-model';

const SELECTED_ID = 'track-selected';
const OTHER_ID = 'track-other';
const SELECTED_NAME = 'Lead:One';

function bounceProject(options: {
  normalizedReference?: boolean;
  sendGain?: number;
} = {}): Project {
  const normalized = options.normalizedReference ?? false;
  return {
    id: 'project-track-bounce-e2e',
    schemaVersion: CURRENT_SCHEMA_VERSION,
    swing: 0,
    hiHatChoke: false,
    title: 'Track/Bounce E2E',
    bpm: 120,
    timeSignature: [4, 4],
    key: 'C',
    scale: 'major',
    lengthBars: 1,
    lengthBeats: 4,
    tempoMap: [
      { id: 'tempo-0', beat: 0, bpm: 120 },
      { id: 'tempo-1', beat: 2, bpm: 90 },
    ],
    timeSignatureMap: [{
      id: 'signature-0',
      beat: 0,
      numerator: 4,
      denominator: 4,
    }],
    audioAssets: [],
    audioTakeFolders: [],
    automationLanes: [
      {
        id: 'selected-volume',
        bypassed: false,
        target: { type: 'track-volume', trackId: SELECTED_ID },
        points: [
          { id: 'selected-volume-0', beat: 0, value: 0.55, interpolation: 'hold' },
          { id: 'selected-volume-1', beat: 2, value: 0.35, interpolation: 'linear' },
        ],
      },
      {
        id: 'wet-bus-pan',
        bypassed: false,
        target: { type: 'track-pan', trackId: 'bus-wet' },
        points: [
          { id: 'wet-pan-0', beat: 0, value: -0.4, interpolation: 'hold' },
          { id: 'wet-pan-1', beat: 2, value: 0.4, interpolation: 'linear' },
        ],
      },
    ],
    automationReadState: { globalEnabled: true, disabledTrackIds: [] },
    vcaGroups: [],
    sidechains: [],
    trackFreezes: [], trackVersions: [], modulationRoutes: [], midiTakeFolders: [], expressionMaps: [], liveLoopGrid: { scenes: [], cells: [], defaultLaunchQuantize: 'bar' },
    audioRouting: {
      outputs: [
        { sourceTrackId: SELECTED_ID, destination: { type: 'bus', trackId: 'bus-dry' } },
        { sourceTrackId: OTHER_ID, destination: { type: 'master' } },
        { sourceTrackId: 'bus-dry', destination: { type: 'master' } },
        { sourceTrackId: 'bus-wet', destination: { type: 'master' } },
      ],
      sends: [{
        id: 'selected-wet',
        sourceTrackId: SELECTED_ID,
        targetBusId: 'bus-wet',
        position: 'pre-fader',
        gain: options.sendGain ?? 0.35,
        enabled: true,
      }],
    },
    tracks: [
      {
        id: SELECTED_ID,
        name: SELECTED_NAME,
        type: 'instrument',
        role: 'general',
        clips: [{
          id: 'clip-selected',
          trackId: SELECTED_ID,
          type: 'midi',
          startBeat: 0,
          lengthBeats: 4,
          loop: false,
          notes: [{
            id: 'note-selected',
            pitch: 48,
            startBeat: 0,
            durationBeats: 3.5,
            velocity: 72,
          }],
        }],
        volume: 0.55,
        pan: -0.1,
        mute: !normalized,
        solo: normalized,
        instrument: { type: 'synth', preset: 'warmBass' },
        effects: [{
          id: 'selected-filter',
          type: 'filter',
          enabled: true,
          params: { cutoff: 2_400, resonance: 0.2 },
        }],
      },
      {
        id: OTHER_ID,
        name: 'Other Track',
        type: 'instrument',
        role: 'general',
        clips: normalized ? [] : [{
          id: 'clip-other',
          trackId: OTHER_ID,
          type: 'midi',
          startBeat: 0,
          lengthBeats: 4,
          loop: false,
          notes: [{
            id: 'note-other',
            pitch: 72,
            startBeat: 0,
            durationBeats: 3.5,
            velocity: 100,
          }],
        }],
        volume: 0.7,
        pan: 0.25,
        mute: false,
        solo: !normalized,
        instrument: { type: 'synth', preset: 'brightLead' },
        effects: [],
      },
      {
        id: 'bus-dry',
        name: 'Muted Dry Bus',
        type: 'bus',
        role: 'general',
        clips: [],
        volume: 0.8,
        pan: 0,
        mute: !normalized,
        solo: false,
        effects: [],
      },
      {
        id: 'bus-wet',
        name: 'Muted Wet Bus',
        type: 'bus',
        role: 'general',
        clips: [],
        volume: 0.65,
        pan: 0,
        mute: !normalized,
        solo: false,
        effects: [{
          id: 'wet-filter',
          type: 'filter',
          enabled: true,
          params: { cutoff: 1_600, resonance: 0.35 },
        }],
      },
      {
        id: 'track-master',
        name: 'Master',
        type: 'master',
        role: 'general',
        clips: [],
        volume: 0.7,
        pan: 0,
        mute: false,
        solo: false,
        effects: [],
      },
    ],
    chordTrack: [],
    sections: [],
    createdAt: '2026-07-30T00:00:00.000Z',
    updatedAt: '2026-07-30T00:00:00.000Z',
  };
}

async function dismissOnboarding(page: Page): Promise<void> {
  const welcome = page.getByRole('dialog', { name: 'ようこそ' });
  if (await welcome.isVisible()) {
    await welcome.getByRole('button', { name: 'あとで', exact: true }).click();
  }
}

async function importProject(page: Page, project: Project): Promise<void> {
  await page.getByRole('button', { name: '書き出し', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '書き出し / 読み込み', exact: true });
  await dialog.locator('input[type="file"][accept*=".json"]').setInputFiles({
    name: 'track-bounce-fixture.ctsproj.json',
    mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify(project)),
  });
  await expect(dialog).toBeHidden();
}

async function readDownload(download: Download): Promise<Buffer> {
  const stream = await download.createReadStream();
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}

async function exportFromDialog(
  page: Page,
  buttonName: 'WAVエクスポート' | '選択トラックをWAV' | 'プロジェクト書き出し',
): Promise<{ bytes: Buffer; suggestedFilename: string }> {
  await page.getByRole('button', { name: '書き出し', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '書き出し / 読み込み', exact: true });
  const downloadPromise = page.waitForEvent('download');
  await dialog.getByRole('button', { name: buttonName, exact: true }).click();
  const download = await downloadPromise;
  const bytes = await readDownload(download);
  await dialog.getByRole('button', { name: '閉じる', exact: true }).click();
  return { bytes, suggestedFilename: download.suggestedFilename() };
}

function pcmSamples(wav: Buffer): Int16Array {
  expect(wav.subarray(0, 4).toString('ascii')).toBe('RIFF');
  expect(wav.subarray(8, 12).toString('ascii')).toBe('WAVE');
  for (let offset = 12; offset + 8 <= wav.length; ) {
    const chunkId = wav.subarray(offset, offset + 4).toString('ascii');
    const chunkSize = wav.readUInt32LE(offset + 4);
    const payloadOffset = offset + 8;
    if (payloadOffset + chunkSize > wav.length) throw new Error('Invalid WAV chunk length');
    if (chunkId === 'data') {
      const data = wav.subarray(payloadOffset, payloadOffset + chunkSize);
      return new Int16Array(
        data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength),
      );
    }
    offset = payloadOffset + chunkSize + (chunkSize % 2);
  }
  throw new Error('WAV data chunk missing');
}

function expectPcmEqualWithinOneLsb(actual: Buffer, expected: Buffer): void {
  expect(actual.length).toBe(expected.length);
  expect(actual.subarray(0, 44)).toEqual(expected.subarray(0, 44));

  const actualSamples = pcmSamples(actual);
  const expectedSamples = pcmSamples(expected);
  expect(actualSamples.length).toBe(expectedSamples.length);

  let differingSamples = 0;
  let maxAbsoluteDelta = 0;
  for (let index = 0; index < actualSamples.length; index += 1) {
    const absoluteDelta = Math.abs(actualSamples[index]! - expectedSamples[index]!);
    if (absoluteDelta > 0) differingSamples += 1;
    maxAbsoluteDelta = Math.max(maxAbsoluteDelta, absoluteDelta);
  }

  // OfflineAudioContext summation can cross the PCM16 rounding boundary for
  // a sparse set of samples on different OS/CPU combinations. Keep at least
  // 99.95% bit-identical while requiring every remaining sample within 1 LSB.
  expect(differingSamples / Math.max(1, actualSamples.length))
    .toBeLessThanOrEqual(0.0005);
  expect(maxAbsoluteDelta).toBeLessThanOrEqual(1);
}

test.beforeEach(async ({ page }) => {
  await page.goto('/');
  await dismissOnboarding(page);
});

test('selected Track WAV bounce is offered with its scope explained', async ({ page }) => {
  await importProject(page, bounceProject());
  await page.getByRole('button', { name: '書き出し', exact: true }).click();
  await expect(page.getByText('選択トラックをWAV')).toBeVisible();
  await expect(page.getByText(/楽器・ドラム・オーディオに対応/)).toBeVisible();
  await expect(page.getByText(/保存済みのミュート／ソロは無視/)).toBeVisible();
  await expect(page.getByText(/加算しても元のミックス/)).toBeVisible();
});

test('neutral macros render identical PCM and long macros preserve the last note', async ({ page }) => {
  const project = bounceProject({ normalizedReference: true });
  const track = project.tracks[0]!;
  const clip = track.clips[0]!;
  track.effects = [];
  project.automationLanes = [];
  project.audioRouting.sends = [];
  // Two oscillator inputs keep Chromium's floating-point sum independent of input order.
  track.instrument = { type: 'synth', preset: 'p22:glassPad' };
  clip.notes = [{ id: 'ending-note', pitch: 48, startBeat: 3.875, durationBeats: 0.125, velocity: 100 }];

  await importProject(page, project);
  const original = await exportFromDialog(page, 'WAVエクスポート');
  expect(pcmSamples(original.bytes).some((sample) => sample !== 0)).toBe(true);

  track.instrument.params = {
    macroBrightness: 0.5, macroRelease: 0.5, macroWidth: 0, macroAttack: 0.5,
  };
  await importProject(page, project);
  const neutral = await exportFromDialog(page, 'WAVエクスポート');
  expect(neutral.bytes.equals(original.bytes)).toBe(true);

  track.instrument.params = { macroAttack: 1, macroRelease: 1 };
  await importProject(page, project);
  const extended = await exportFromDialog(page, 'WAVエクスポート');
  const extendedPcm = pcmSamples(extended.bytes);
  expect(extendedPcm.length).toBeGreaterThan(pcmSamples(original.bytes).length);
  const sampleRate = extended.bytes.readUInt32LE(24);
  const endOfEnvelope = (1 + 1.875 * (60 / 90)) + 2 + 0.6 + 4;
  const duringRelease = Math.floor((endOfEnvelope - 0.1) * sampleRate) * 2;
  expect(extendedPcm.subarray(duringRelease, duringRelease + 512).some(
    (sample) => sample !== 0,
  )).toBe(true);
});

test('downloads immutable routed PCM equal to a normalized solo reference', async ({ page }) => {
  const original = bounceProject();
  await importProject(page, original);
  const selectedControl = page.getByRole('button', {
    name: `${SELECTED_NAME} トラックを選択`,
    exact: true,
  });
  await selectedControl.click();
  await expect(selectedControl).toHaveAttribute('aria-pressed', 'true');

  const before = await exportFromDialog(page, 'プロジェクト書き出し');
  const fullMix = await exportFromDialog(page, 'WAVエクスポート');
  const selected = await exportFromDialog(page, '選択トラックをWAV');
  const after = await exportFromDialog(page, 'プロジェクト書き出し');

  expect(selected.suggestedFilename).toBe('Track_Bounce_E2E - Lead_One.wav');
  expect(after.bytes).toEqual(before.bytes);
  await expect(selectedControl).toHaveAttribute('aria-pressed', 'true');
  const selectedPcm = pcmSamples(selected.bytes);
  expect([...selectedPcm].some((sample) => sample !== 0)).toBe(true);
  expect(selected.bytes).not.toEqual(fullMix.bytes);

  await page.getByRole('button', {
    name: 'Other Track トラックを選択',
    exact: true,
  }).click();
  const other = await exportFromDialog(page, '選択トラックをWAV');
  expect(selected.bytes).not.toEqual(other.bytes);

  await importProject(page, bounceProject({ normalizedReference: true }));
  const normalized = await exportFromDialog(page, 'WAVエクスポート');
  expectPcmEqualWithinOneLsb(selected.bytes, normalized.bytes);

  await importProject(page, bounceProject({ sendGain: 1.5 }));
  const changedSend = await exportFromDialog(page, '選択トラックをWAV');
  expect(selected.bytes).not.toEqual(changedSend.bytes);
});

test('VCA scales quiet automated samples and mute silences an isolated stem', async ({ page }) => {
  const project = bounceProject({ normalizedReference: true, sendGain: 0 });
  project.tracks[0]!.clips[0]!.notes![0]!.velocity = 12;
  project.tracks.find(t => t.type === 'master')!.volume = 0.2;
  await importProject(page, project);
  const original = pcmSamples((await exportFromDialog(page, 'WAVエクスポート')).bytes);
  const group = { id: 'quiet', name: 'Quiet', gain: 0.5, mute: false, memberTrackIds: [SELECTED_ID] };
  await importProject(page, { ...project, vcaGroups: [group] });
  const half = pcmSamples((await exportFromDialog(page, 'WAVエクスポート')).bytes);
  expect(half.length).toBe(original.length);
  expect(original.some(v => Math.abs(v) > 10)).toBe(true);
  expect(half.every((v,i) => Math.abs(v - original[i]! / 2) <= 1)).toBe(true);
  await importProject(page, { ...project, vcaGroups: [{ ...group, mute: true }] });
  const silent = pcmSamples((await exportFromDialog(page, '選択トラックをWAV')).bytes);
  expect(silent.every(v => v === 0)).toBe(true);
});

test('exports identical wet WAV bytes before and after reopening frozen metadata', async ({page}) => {
  const p = bounceProject({normalizedReference:true});
  p.vcaGroups = [{id:'keys',name:'Keys',gain:.7,mute:false,memberTrackIds:[SELECTED_ID]}];
  await importProject(page,p);
  const freeze = page.getByRole('button',{name:SELECTED_NAME+' フリーズ',exact:true});
  await freeze.click();
  await expect(freeze).toHaveAttribute('aria-pressed','true');
  const saved = JSON.parse((await exportFromDialog(page,'プロジェクト書き出し')).bytes.toString()) as Project;
  expect(saved.trackFreezes).toHaveLength(1);
  const warm = await exportFromDialog(page,'WAVエクスポート');
  await importProject(page,saved);
  await expect(page.getByRole('button',{name:SELECTED_NAME+' 再フリーズ',exact:true})).toHaveCount(1);
  const cold = await exportFromDialog(page,'WAVエクスポート');
  expect(cold.bytes.equals(warm.bytes)).toBe(true);
});

test('renders each canonical synth preset to distinct, repeatable, non-silent PCM', async ({ page }) => {
  const project = createEmptyProject({ title: 'Canonical synth WAV', lengthBars: 1 });
  const melody = project.tracks.find((track) => track.role === 'learning.melody')!;
  melody.clips[0]!.notes = [
    { id: 'preset-wav-note', pitch: 60, startBeat: 0, durationBeats: 2, velocity: 90 },
  ];

  await page.goto('/');
  await dismissOnboarding(page);
  await importProject(page, project);
  await page.getByRole('button', { name: 'Melody トラックを選択', exact: true }).click();
  const selector = page.getByRole('combobox', { name: 'Melody 音色', exact: true });
  const priorAttacks: Int16Array[] = [];
  for (const preset of ['softPad', 'brightPluck', 'warmBass', 'brightLead']) {
    await test.step(preset, async () => {
      await selector.selectOption(preset);
      const first = await exportFromDialog(page, 'WAVエクスポート');
      const second = await exportFromDialog(page, 'WAVエクスポート');
      const pcm = pcmSamples(first.bytes);
      expect(pcm.some((sample) => sample !== 0)).toBe(true);
      expect(second.bytes.equals(first.bytes)).toBe(true);
      const attack = pcm.slice(0, 8_192);
      for (const prior of priorAttacks) {
        expect(attack.some((sample, index) => sample !== prior[index])).toBe(true);
      }
      priorAttacks.push(attack);
    });
  }
});
