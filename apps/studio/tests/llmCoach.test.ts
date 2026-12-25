import { IncomingMessage, ServerResponse } from 'node:http';
import { Socket } from 'node:net';
import type { Connect, ViteDevServer } from 'vite';
import { buildUserPrompt, llmProxyPlugin, validateLlmProxyRequest } from '../llmProxyPlugin.mjs';
import { createDefaultProject } from '../src/state/defaultProject';
import { describe, expect, it, vi } from 'vitest';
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

describe('validateLlmProxyRequest', () => {
  it.each([
    ['LOCALHOST:5173', 'http://localhost:5173', 'same-origin'],
    ['127.0.0.1', 'https://127.0.0.1', 'same-site'],
    ['[::1]:8080', 'http://[::1]:8080', 'none'],
  ])('accepts JSON from %s', (host, origin, site) => {
    expect(validateLlmProxyRequest({
      method: 'POST',
      headers: { host, origin, 'sec-fetch-site': site, 'content-type': 'Application/JSON ; charset=utf-8' },
    })).toEqual({ ok: true });
  });

  it('allows GET without Content-Type or optional browser headers', () => {
    expect(validateLlmProxyRequest({ method: 'GET', headers: { host: 'localhost' } })).toEqual({ ok: true });
  });

  it.each([
    {},
    { host: 'localhost.example.org:5173' },
    { host: 'localhost:65536' },
    { host: 'localhost', origin: 'https://example.org' },
    { host: 'localhost', origin: 'http://127.0.0.1' },
    { host: 'localhost:5173', origin: 'http://localhost:5174' },
    { host: 'localhost', origin: 'not a URL' },
    { host: 'localhost', origin: 'null' },
    { host: 'localhost', origin: 'ftp://localhost' },
    { host: 'localhost', origin: 'http://user@localhost' },
    { host: 'localhost', 'sec-fetch-site': 'cross-site' },
    { host: 'localhost', 'sec-fetch-site': 'unknown' },
  ])('rejects untrusted headers %j even on GET', (headers) => {
    expect(validateLlmProxyRequest({ method: 'GET', headers })).toEqual({
      ok: false, status: 403, error: expect.any(String),
    });
  });

  it.each([undefined, 'text/plain', 'application/jsonp'])('rejects POST with Content-Type %s', (type) => {
    expect(validateLlmProxyRequest({
      method: 'POST', headers: { host: 'localhost', 'content-type': type },
    })).toEqual({ ok: false, status: 415, error: expect.any(String) });
  });
});

describe('LLM proxy middleware', () => {
  it.each([
    {
      name: 'a malformed Origin',
      headers: { origin: 'not a URL' },
      status: 403,
      error: 'Origin がローカル開発サーバーと一致しません。',
    },
    {
      name: 'an Origin that does not match Host',
      headers: { origin: 'http://localhost:5174' },
      status: 403,
      error: 'Origin がローカル開発サーバーと一致しません。',
    },
    {
      name: 'a non-loopback Host',
      headers: { host: 'app.example.com' },
      status: 403,
      error: 'Host がローカル開発サーバーではありません。',
    },
    {
      name: 'a non-JSON Content-Type',
      headers: { 'content-type': 'text/plain' },
      status: 415,
      error: 'Content-Type に application/json を指定してください。',
    },
  ])('rejects $name with JSON before reading the request body', async ({ headers, status, error }) => {
    const use = vi.fn<(middleware: Connect.NextHandleFunction) => void>();
    const { configureServer } = llmProxyPlugin();
    if (typeof configureServer !== 'function') throw new Error('Expected a configureServer hook');
    await configureServer.call(
      {} as ThisParameterType<typeof configureServer>,
      { middlewares: { use } } as unknown as ViteDevServer,
    );
    expect(use).toHaveBeenCalledTimes(1);
    const middleware = use.mock.lastCall?.[0];
    if (!middleware) throw new Error('Expected the LLM proxy middleware to be registered');

    const req = new IncomingMessage(new Socket());
    req.method = 'POST';
    req.url = '/api/llm/chat';
    req.headers = {
      host: 'localhost:5173',
      origin: 'http://localhost:5173',
      'content-type': 'application/json',
      ...headers,
    };
    const on = vi.spyOn(req, 'on').mockImplementation(() => {
      throw new Error('Request body must not be read');
    });
    const res = new ServerResponse(req);
    const end = vi.spyOn(res, 'end').mockReturnValue(res);
    const next = vi.fn();

    await middleware(req, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(on).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(status);
    expect(res.getHeader('Content-Type')).toBe('application/json; charset=utf-8');
    expect(end).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(end.mock.lastCall?.[0]))).toEqual({ ok: false, error });
  });
});
