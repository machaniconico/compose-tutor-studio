import type { LlmCoachRequest, LlmCoachResponse, LlmProxyStatus } from './llmCoach';

const OFFLINE_STATUS: LlmProxyStatus = {
  available: false,
  clis: {
    'claude-cli': false,
    'codex-cli': false,
    'gemini-cli': false,
    'opencode-cli': false,
    'hermes-cli': false,
  },
  envKeys: {
    openai: false,
    gemini: false,
    anthropic: false,
    deepseek: false,
  },
};

/** Same-origin local proxy status check (only called when the user opens the LLM panel). */
export async function fetchLlmProxyStatus(): Promise<LlmProxyStatus> {
  try {
    const res = await fetch('/api/llm/status', { method: 'GET' });
    if (!res.ok) return OFFLINE_STATUS;
    const data: unknown = await res.json();
    if (!data || typeof data !== 'object') return OFFLINE_STATUS;
    return data as LlmProxyStatus;
  } catch {
    return OFFLINE_STATUS;
  }
}

/** Explicit, user-consented request to the same-origin local LLM proxy (/api/llm/chat). */
export async function sendLlmCoachRequest(request: LlmCoachRequest): Promise<LlmCoachResponse> {
  if (!request.consent) {
    return { ok: false, error: '送信前の同意チェックを入れてから実行してください。' };
  }
  try {
    const res = await fetch('/api/llm/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(request),
    });
    const data: unknown = await res.json();
    if (data && typeof data === 'object' && 'ok' in data) {
      return data as LlmCoachResponse;
    }
    return { ok: false, error: `応答の形式が不正です (HTTP ${res.status})。` };
  } catch (error) {
    return {
      ok: false,
      error:
        error instanceof Error
          ? `ローカルプロキシへ接続できませんでした: ${error.message}`
          : 'ローカルプロキシへ接続できませんでした。',
    };
  }
}
