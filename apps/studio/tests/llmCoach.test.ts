import { buildUserPrompt } from '../llmProxyPlugin.mjs';
import { createDefaultProject } from '../src/state/defaultProject';
import { describe, expect, it } from 'vitest';
import { createEmptyProject } from '@cts/project-model';
import {
  LLM_PROVIDERS,
  buildLlmCoachPayload,
  runMockLlmCoach,
} from '../src/features/assistant/llmCoach';

describe('llmCoach', () => {
  it('registers offline, subscription CLIs (including Hermes & OpenCode), local, and cloud providers (including DeepSeek)', () => {
    const ids = new Set(LLM_PROVIDERS.map((p) => p.id));
    for (const required of [
      'mock',
      'claude-cli',
      'codex-cli',
      'gemini-cli',
      'opencode-cli',
      'hermes-cli',
      'local-openai',
      'openai',
      'gemini',
      'anthropic',
      'deepseek',
    ] as const) {
      expect(ids.has(required)).toBe(true);
    }
  });

  it('builds a metadata-only coaching payload without audio bytes or file paths', () => {
    const project = createEmptyProject();
    const payload = buildLlmCoachPayload(project, '  次のコード案を教えて  ');
    expect(payload.key).toBe(project.key);
    expect(payload.bpm).toBe(project.bpm);
    expect(payload.question).toBe('次のコード案を教えて');
    expect(Array.isArray(payload.chordProgression)).toBe(true);
    expect(Array.isArray(payload.melodyNotes)).toBe(true);
    expect('audioAssets' in payload).toBe(false);
  });

  it('produces deterministic offline advice via runMockLlmCoach', () => {
    const project = createEmptyProject();
    const res = runMockLlmCoach(project, 'メロディのコツ');
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.provider).toBe('mock');
      expect(res.reply).toContain('メロディのコツ');
    }
  });
});

describe('Advisor context', () => {
  const context = { activeView: 'pianoRoll', pianoRollMode: 'roll', pianoRollTool: 'pencil' } as const;

  it('keeps legacy payloads unchanged and limits context to musical metadata', () => {
    const project = createDefaultProject();
    project.sections[0]!.name = 'private section';
    project.tracks[0]!.name = 'private track';
    expect(buildLlmCoachPayload(project, 'test')).not.toHaveProperty('activeView');
    const payload = buildLlmCoachPayload(project, 'test', context);
    expect(payload).toMatchObject({
      activeView: 'pianoRoll', activeTool: '鉛筆',
      trackSummary: ['drums: 0', 'bass: 0', 'melody: 0'],
    });
    expect(payload.sections?.[0]).toContain('開始 1小節目');
    expect(JSON.stringify(payload)).not.toContain('private');
    expect(buildLlmCoachPayload(project, '', { ...context, pianoRollMode: 'score' }).activeTool).toBe('五線譜ビュー');
    const prompt = buildUserPrompt(payload);
    for (const text of ['pianoRoll', '鉛筆', '開始 1小節目', 'bass: 0']) expect(prompt).toContain(text);
  });

  it('bounds context and strips extra lines and control characters in the shared prompt', () => {
    const prompt = buildUserPrompt({
      activeTool: '鉛筆\n\u0000続き', activeView: 'x'.repeat(1000),
      sections: [...Array(16).fill('verse'), 'overflow'], trackSummary: [null, 42, 'bass: 0'],
    });
    expect(prompt).toContain('鉛筆  続き');
    expect(prompt).not.toContain('x'.repeat(81));
    expect(prompt).not.toContain('overflow');
    expect(prompt).toContain('bass: 0');
  });

  it('explains the active tool and the next missing part offline', () => {
    const result = runMockLlmCoach(createDefaultProject(), '次は？', context);
    expect(result).toMatchObject({ ok: true, reply: expect.stringMatching(/ピアノロール.*鉛筆[\s\S]*つぎの一歩：.*ドラム/) });
  });
});
