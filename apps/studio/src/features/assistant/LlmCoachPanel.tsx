import { useEffect, useMemo, useRef, useState } from 'react';
import { useStore } from '../../state/store';
import {
  LLM_PROVIDERS,
  LLM_PROVIDER_BY_ID,
  buildLlmCoachPayload,
  runMockLlmCoach,
  type LlmProviderId,
  type LlmProxyStatus,
} from './llmCoach';
import { fetchLlmProxyStatus, sendLlmCoachRequest } from './llmCoachClient';
import { revealQuickTarget } from '../common/quickTarget';
import { consumeAssistantHandoff, useAssistantHandoff } from '../../state/assistantHandoff';

const PRESET_QUESTIONS = [
  '次の4小節につながるコード進行を3案、理由つきで教えて',
  '今のメロディをもっと印象的にするコツを教えて',
  'このコード進行に合うベースとドラムの工夫を教えて',
  '今使っているツールの次に何をすると曲が良くなるか教えて',
] as const;

export function LlmCoachPanel() {
  const project = useStore((s) => s.project);
  const activeView = useStore(s => s.editor.activeView);
  const pianoRollMode = useStore(s => s.editor.pianoRollMode);
  const pianoRollTool = useStore(s => s.editor.pianoRollTool);
  const scaleSnap = useStore(s => s.editor.scaleSnap);
  const context = useMemo(() => ({ activeView, pianoRollMode, pianoRollTool, scaleSnap }),
    [activeView, pianoRollMode, pianoRollTool, scaleSnap]);
  const [open, setOpen] = useState(false);
  const [status, setStatus] = useState<LlmProxyStatus | null>(null);
  const [provider, setProvider] = useState<LlmProviderId>('mock');
  const [model, setModel] = useState('');
  const [baseUrl, setBaseUrl] = useState('http://127.0.0.1:11434/v1');
  const [apiKey, setApiKey] = useState('');
  const [question, setQuestion] = useState<string>(PRESET_QUESTIONS[0]);
  const [consent, setConsent] = useState(false);
  const [showPreview, setShowPreview] = useState(false);
  const [busy, setBusy] = useState(false);
  const [reply, setReply] = useState<string | null>(null);
  const [replyMeta, setReplyMeta] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const meta = LLM_PROVIDER_BY_ID[provider];
  const payload = useMemo(
    () => buildLlmCoachPayload(project, question, context),
    [project, question, context],
  );

  useEffect(() => {
    setConsent(false);
  }, [payload, provider]);

  const onToggleOpen = (nextOpen: boolean) => {
    setOpen(nextOpen);
    if (nextOpen && status === null) {
      void fetchLlmProxyStatus().then(setStatus);
    }
  };

  // インスペクターからの質問は下書きまで。送信も同意チェックも利用者の操作に任せる。
  const detailsRef = useRef<HTMLDetailsElement | null>(null);
  const questionRef = useRef<HTMLTextAreaElement | null>(null);
  const handoff = useAssistantHandoff('llm-coach');
  const [revealCount, setRevealCount] = useState(0);

  useEffect(() => {
    if (!handoff) return;
    const intent = consumeAssistantHandoff('llm-coach');
    if (!intent) return;
    // details の toggle イベントが onToggleOpen を呼び、接続状態もそこで取得する。
    setOpen(true);
    setQuestion(intent.question);
    // 質問が変わると送信内容も変わるので、同意は取り直す。
    setConsent(false);
    setError(null);
    setReply(null);
    setReplyMeta(null);
    setRevealCount((count) => count + 1);
  }, [handoff]);

  // 開いた状態が描画されてからでないと、質問欄へフォーカスできない。
  useEffect(() => {
    if (revealCount === 0 || !detailsRef.current) return;
    revealQuickTarget(detailsRef.current, { focus: questionRef.current });
  }, [revealCount]);

  const onProviderChange = (nextId: LlmProviderId) => {
    setProvider(nextId);
    const nextMeta = LLM_PROVIDER_BY_ID[nextId];
    setModel(nextMeta.defaultModel);
    if (nextMeta.defaultBaseUrl) setBaseUrl(nextMeta.defaultBaseUrl);
    setError(null);
  };

  const isOfflineMock = provider === 'mock';
  const canSubmit = !busy && question.trim().length > 0 && (isOfflineMock || consent);

  const onSubmit = async () => {
    if (!canSubmit) return;
    setError(null);
    if (isOfflineMock) {
      const result = runMockLlmCoach(project, question, context);
      if (result.ok) {
        setReply(result.reply);
        setReplyMeta(`${meta.label} (${result.model})`);
      }
      return;
    }
    setBusy(true);
    try {
      const result = await sendLlmCoachRequest({
        provider,
        model: model.trim() || undefined,
        baseUrl: meta.needsBaseUrl ? baseUrl.trim() : undefined,
        apiKey: meta.needsApiKey && apiKey.trim() ? apiKey.trim() : undefined,
        consent,
        payload,
      });
      if (result.ok) {
        setReply(result.reply);
        setReplyMeta(`${meta.label} (${result.model})`);
      } else {
        setError(result.error);
      }
    } finally {
      setBusy(false);
    }
  };

  const cliBadge = (id: LlmProviderId): string => {
    if (!status) return '';
    if (id in status.clis) {
      return status.clis[id as keyof LlmProxyStatus['clis']] ? '（利用可）' : '（未検出）';
    }
    if (id in status.envKeys) {
      return status.envKeys[id as keyof LlmProxyStatus['envKeys']] ? '（環境変数あり）' : '';
    }
    return '';
  };

  return (
    <details
      ref={detailsRef}
      className="llm-coach"
      data-quick-target="llm-coach"
      open={open}
      onToggle={(e) => onToggleOpen(e.currentTarget.open)}
    >
      <summary className="llm-coach__summary">
        <span>AI 作曲コーチ（ローカル / クラウド LLM）</span>
        <span className="llm-coach__badge">任意・既定OFF</span>
      </summary>

      <div className="llm-coach__body">
        <label className="llm-coach__field">
          <span>接続先プロバイダ</span>
          <select
            aria-label="LLMプロバイダ"
            value={provider}
            onChange={(e) => onProviderChange(e.target.value as LlmProviderId)}
          >
            <optgroup label="オフライン">
              {LLM_PROVIDERS.filter((p) => p.group === 'offline').map((p) => (
                <option key={p.id} value={p.id}>{p.label}</option>
              ))}
            </optgroup>
            <optgroup label="サブスク枠（ローカルCLI）">
              {LLM_PROVIDERS.filter((p) => p.group === 'subscription-cli').map((p) => (
                <option key={p.id} value={p.id}>
                  {p.label}{cliBadge(p.id)}
                </option>
              ))}
            </optgroup>
            <optgroup label="ローカルサーバー">
              {LLM_PROVIDERS.filter((p) => p.group === 'local-server').map((p) => (
                <option key={p.id} value={p.id}>{p.label}</option>
              ))}
            </optgroup>
            <optgroup label="クラウド API（プロキシ経由）">
              {LLM_PROVIDERS.filter((p) => p.group === 'cloud-api').map((p) => (
                <option key={p.id} value={p.id}>
                  {p.label}{cliBadge(p.id)}
                </option>
              ))}
            </optgroup>
          </select>
        </label>

        <p className="llm-coach__desc">{meta.description}</p>

        {!isOfflineMock ? (
          <label className="llm-coach__field">
            <span>モデル名（任意）</span>
            <input
              type="text"
              value={model}
              placeholder={meta.defaultModel || '既定モデルを使用'}
              onChange={(e) => setModel(e.target.value)}
            />
          </label>
        ) : null}

        {meta.needsBaseUrl ? (
          <label className="llm-coach__field">
            <span>ローカルエンドポイント（127.0.0.1 / localhost のみ）</span>
            <input
              type="text"
              value={baseUrl}
              placeholder="http://127.0.0.1:11434/v1"
              onChange={(e) => setBaseUrl(e.target.value)}
            />
          </label>
        ) : null}

        {meta.needsApiKey ? (
          <label className="llm-coach__field">
            <span>
              API キー（メモリ内のみ保持・未入力時は環境変数 {meta.envVarHint} を使用）
            </span>
            <input
              type="password"
              autoComplete="off"
              value={apiKey}
              placeholder={meta.envVarHint ? `${meta.envVarHint} が設定済みなら空でOK` : 'APIキー'}
              onChange={(e) => setApiKey(e.target.value)}
            />
          </label>
        ) : null}

        <div className="llm-coach__presets" role="group" aria-label="質問テンプレート">
          {PRESET_QUESTIONS.map((q) => (
            <button
              key={q}
              type="button"
              className="llm-coach__preset-btn"
              aria-label={q}
              title={q}
              onClick={() => setQuestion(q)}
            >
              {q.slice(0, 14)}…
            </button>
          ))}
        </div>

        <label className="llm-coach__field">
          <span>コーチへの質問</span>
          <textarea
            ref={questionRef}
            rows={2}
            value={question}
            onChange={(e) => setQuestion(e.target.value)}
            placeholder="例: サビに向けて盛り上がるコード進行を教えて"
          />
        </label>

        {!isOfflineMock ? (
          <div className="llm-coach__consent-box">
            <p className="llm-coach__notice">
              AI Coachに送信されるのは、現在のキー、BPM、コード進行、MIDIノート情報、表示中の画面とツール、曲の構成、各パートの音数、あなたの質問です。音声ファイルは送信されません。送信内容を確認してから続行してください。
            </p>
            <button
              type="button"
              className="llm-coach__preview-toggle"
              onClick={() => setShowPreview((v) => !v)}
            >
              {showPreview ? '送信内容プレビューを隠す' : '送信内容プレビューを確認'}
            </button>
            {showPreview ? (
              <pre className="llm-coach__preview">{JSON.stringify(payload, null, 2)}</pre>
            ) : null}
            <label className="llm-coach__consent-check">
              <input
                type="checkbox"
                checked={consent}
                onChange={(e) => setConsent(e.target.checked)}
              />
              <span>送信内容を確認し、選択したプロバイダへの送信に同意する</span>
            </label>
          </div>
        ) : null}

        <button
          type="button"
          className="llm-coach__submit"
          disabled={!canSubmit}
          onClick={() => void onSubmit()}
        >
          {busy ? '問い合わせ中…' : isOfflineMock ? 'オフラインで提案を表示' : 'AI コーチに相談する'}
        </button>

        {error ? (
          <div className="llm-coach__error" role="alert">
            {error}
          </div>
        ) : null}

        {reply ? (
          <div className="llm-coach__reply" aria-live="polite">
            {replyMeta ? <div className="llm-coach__reply-meta">{replyMeta}</div> : null}
            <pre className="llm-coach__reply-text">{reply}</pre>
          </div>
        ) : null}
      </div>
    </details>
  );
}
