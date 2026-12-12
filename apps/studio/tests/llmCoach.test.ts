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
