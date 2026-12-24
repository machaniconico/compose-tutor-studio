import { findLearningTrack, type Project } from '@cts/project-model';
import { midiToNoteName } from '@cts/theory-engine';
import { analyzeProjectForCoaching, melodyNotesOnProjectTimeline } from '../../state/coach';

import { countParts, resolveActiveToolGuide, resolveNextStepAdvice, type ToolContext } from '../common/toolGuideCatalog';

type CoachContext = Pick<ToolContext, 'activeView'> & Partial<Omit<ToolContext, 'activeView'>>;

function contextGuide(context: CoachContext) {
  return resolveActiveToolGuide({ pianoRollMode: 'roll', pianoRollTool: 'smart', scaleSnap: false, ...context });
}

export type LlmProviderId =
  | 'mock'
  | 'claude-cli'
  | 'codex-cli'
  | 'gemini-cli'
  | 'opencode-cli'
  | 'hermes-cli'
  | 'local-openai'
  | 'openai'
  | 'gemini'
  | 'anthropic'
  | 'deepseek';

export type LlmProviderGroup = 'offline' | 'subscription-cli' | 'local-server' | 'cloud-api';

export type LlmProviderMeta = Readonly<{
  id: LlmProviderId;
  label: string;
  group: LlmProviderGroup;
  defaultModel: string;
  needsApiKey: boolean;
  needsBaseUrl: boolean;
  defaultBaseUrl?: string;
  envVarHint?: string;
  description: string;
}>;

export const LLM_PROVIDERS: readonly LlmProviderMeta[] = [
  {
    id: 'mock',
    label: 'オフライン（内蔵モック）',
    group: 'offline',
    defaultModel: 'local-theory',
    needsApiKey: false,
    needsBaseUrl: false,
    description: '外部通信なしで、現在のコード進行とメロディ解析からアドバイスを返します。',
  },
  {
    id: 'claude-cli',
    label: 'Claude Code CLI（サブスク枠）',
    group: 'subscription-cli',
    defaultModel: '',
    needsApiKey: false,
    needsBaseUrl: false,
    description: 'ローカルの claude CLI を使用します（APIキー不要・サブスク枠利用）。',
  },
  {
    id: 'codex-cli',
    label: 'Codex CLI（OpenAIサブスク枠）',
    group: 'subscription-cli',
    defaultModel: '',
    needsApiKey: false,
    needsBaseUrl: false,
    description: 'ローカルの codex CLI を使用します（APIキー不要・サブスク枠利用）。',
  },
  {
    id: 'gemini-cli',
    label: 'Gemini CLI（Googleサブスク枠）',
    group: 'subscription-cli',
    defaultModel: '',
    needsApiKey: false,
    needsBaseUrl: false,
    description: 'ローカルの gemini CLI を使用します（APIキー不要・サブスク枠利用）。',
  },
  {
    id: 'opencode-cli',
    label: 'OpenCode CLI',
    group: 'subscription-cli',
    defaultModel: '',
    needsApiKey: false,
    needsBaseUrl: false,
    description: 'ローカルの opencode CLI（opencode run）を使用します。',
  },
  {
    id: 'hermes-cli',
    label: 'Hermes CLI',
    group: 'subscription-cli',
    defaultModel: '',
    needsApiKey: false,
    needsBaseUrl: false,
    description: 'ローカルの hermes CLI（hermes -z）を使用します。',
  },
  {
    id: 'local-openai',
    label: 'ローカルサーバー（Ollama / LM Studio 等）',
    group: 'local-server',
    defaultModel: 'llama3.1',
    needsApiKey: false,
    needsBaseUrl: true,
    defaultBaseUrl: 'http://127.0.0.1:11434/v1',
    description: '手元の OpenAI 互換サーバー（Ollama / LM Studio / ローカル Hermes）に接続します。',
  },
  {
    id: 'openai',
    label: 'OpenAI API（GPT系）',
    group: 'cloud-api',
    defaultModel: 'gpt-4o-mini',
    needsApiKey: true,
    needsBaseUrl: false,
    envVarHint: 'OPENAI_API_KEY',
    description: 'OpenAI REST API にローカルプロキシ経由で接続します。',
  },
  {
    id: 'gemini',
    label: 'Google Gemini API',
    group: 'cloud-api',
    defaultModel: 'gemini-2.5-flash',
    needsApiKey: true,
    needsBaseUrl: false,
    envVarHint: 'GEMINI_API_KEY',
    description: 'Google Gemini REST API にローカルプロキシ経由で接続します。',
  },
  {
    id: 'anthropic',
    label: 'Anthropic Claude API',
    group: 'cloud-api',
    defaultModel: 'claude-sonnet-4-5',
    needsApiKey: true,
    needsBaseUrl: false,
    envVarHint: 'ANTHROPIC_API_KEY',
    description: 'Anthropic Messages API にローカルプロキシ経由で接続します。',
  },
  {
    id: 'deepseek',
    label: 'DeepSeek API',
    group: 'cloud-api',
    defaultModel: 'deepseek-chat',
    needsApiKey: true,
    needsBaseUrl: false,
    envVarHint: 'DEEPSEEK_API_KEY',
    description: 'DeepSeek REST API にローカルプロキシ経由で接続します。',
  },
];

export const LLM_PROVIDER_BY_ID: Readonly<Record<LlmProviderId, LlmProviderMeta>> =
  Object.fromEntries(LLM_PROVIDERS.map((p) => [p.id, p])) as Record<LlmProviderId, LlmProviderMeta>;

export type LlmCoachPayload = Readonly<{
  key: string;
  scale: string;
  bpm: number;
  timeSignature: readonly [number, number];
  lengthBeats: number;
  chordProgression: readonly { bar: number; symbol: string }[];
  melodyNotes: readonly { note: string; startBeat: number; durationBeats: number }[];
  question: string;
  activeView?: string;
  activeTool?: string;
  sections?: readonly string[];
  trackSummary?: readonly string[];
}>;

export type LlmCoachRequest = Readonly<{
  provider: LlmProviderId;
  model?: string;
  baseUrl?: string;
  apiKey?: string;
  consent: boolean;
  payload: LlmCoachPayload;
}>;

export type LlmCoachResponse = Readonly<{
  ok: true;
  provider: LlmProviderId;
  model: string;
  reply: string;
}> | Readonly<{
  ok: false;
  error: string;
}>;

export type LlmProxyStatus = Readonly<{
  available: boolean;
  clis: Readonly<Record<'claude-cli' | 'codex-cli' | 'gemini-cli' | 'opencode-cli' | 'hermes-cli', boolean>>;
  envKeys: Readonly<Record<'openai' | 'gemini' | 'anthropic' | 'deepseek', boolean>>;
}>;

/**
 * 送信前プレビュー用の安全ペイロードを生成する。
 * 音声ファイル・ローカルパス・個人情報は一切含めない（docs/09_risk_legal_notes.md 準拠）。
 */
export function buildLlmCoachPayload(project: Project, question: string, context?: CoachContext): LlmCoachPayload {
  const [num, den] = project.timeSignature;
  const beatsPerBar = num > 0 && den > 0 ? (num * 4) / den : 4;
  const chordProgression = [...project.chordTrack]
    .sort((a, b) => a.startBeat - b.startBeat)
    .slice(0, 64)
    .map((event) => ({
      bar: Math.floor(event.startBeat / beatsPerBar) + 1,
      symbol: event.symbol,
    }));

  const melodyTrack = findLearningTrack(project, 'Melody');
  const melodyNotes = melodyNotesOnProjectTimeline(project, melodyTrack)
    .slice(0, 64)
    .map((n) => ({
      note: midiToNoteName(n.pitch),
      startBeat: Math.round(n.startBeat * 100) / 100,
      durationBeats: Math.round(n.durationBeats * 100) / 100,
    }));

  return {
    key: project.key,
    scale: project.scale,
    bpm: project.bpm,
    timeSignature: [project.timeSignature[0], project.timeSignature[1]],
    lengthBeats: project.lengthBeats,
    chordProgression,
    melodyNotes,
    question: question.trim(),
    ...(context && {
      activeView: context.activeView,
      activeTool: contextGuide(context).toolLabel,
      sections: project.sections.slice(0, 16).map(section =>
        `${section.type} (開始 ${section.startBar + 1}小節目、${section.lengthBars}小節)`),
      trackSummary: Object.entries(countParts(project)).map(([part, count]) => `${part}: ${count}`),
    }),
  };
}

/** 外部通信を使わないオフライン既定レスポンス。 */
export function runMockLlmCoach(project: Project, question: string, context?: CoachContext): LlmCoachResponse {
  const suggestions = analyzeProjectForCoaching(project);
  const lines: string[] = [
    `【オフライン作曲コーチ】ご質問「${question.trim() || '現在の曲のアドバイス'}」への提案です（キー: ${project.key} ${project.scale} / BPM ${project.bpm}）。`,
    '',
  ];
  if (context) {
    const tool = contextGuide(context);
    const view = context.activeView === 'pianoRoll' && tool.id !== 'score' ? 'ピアノロールの' : '';
    lines.push(`いまは${view}「${tool.toolLabel}」です。${tool.howToUse}`,
      `つぎの一歩：${resolveNextStepAdvice(project, context.activeView).summary}`, '');
  }
  if (!context && suggestions.length === 0) {
    lines.push('・まずはコードトラックに 4 小節のコード進行を置き、そのコードトーン（構成音）からメロディを始めるとまとまりやすくなります。');
  } else {
    for (const item of suggestions.slice(0, 4)) {
      lines.push(`・${item.title}: ${item.detail}`);
    }
  }
  return {
    ok: true,
    provider: 'mock',
    model: 'local-theory',
    reply: lines.join('\n'),
  };
}
