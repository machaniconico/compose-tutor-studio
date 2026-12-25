import type { Plugin } from 'vite';

export function llmProxyPlugin(): Plugin;
export function buildUserPrompt(payload: unknown): string;
export function validateLlmProxyRequest(req: {
  method?: string;
  headers: Record<string, string | string[] | undefined>;
}): { ok: true } | { ok: false; status: 403 | 415; error: string };
