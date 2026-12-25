import { useEffect, useId, useRef, useState } from 'react';
import { Dialog } from '../common/Dialog';
import {
  executeOrphanAudioGc, previewOrphanAudioGc,
  type OrphanAudioGcExecution, type OrphanAudioGcPreview,
  type OrphanAudioGcRefusal, type OrphanAudioGcRequest,
} from '../../platform/orphanAudioGc';

export type OrphanAudioCleanupSectionProps = Readonly<{
  runtimeKind: 'web' | 'native';
  preview?: () => Promise<OrphanAudioGcPreview>;
  execute?: (request: OrphanAudioGcRequest) => Promise<OrphanAudioGcExecution>;
}>;

const refusalMessages: Record<OrphanAudioGcRefusal, string> = {
  'project-busy': 'いまプロジェクトを保存・読み込みしています。終わってからもう一度お試しください。',
  'audio-recording': '録音中は整理できません。録音を止めてからお試しください。',
  'midi-recording': '録音中は整理できません。録音を止めてからお試しください。',
  'transport-active': '再生中は整理できません。再生を止めてからお試しください。',
  'edit-in-progress': '編集の途中です。操作を終えてからお試しください。',
  'asset-activity': '音声の読み込みや書き出しの途中です。終わってからお試しください。',
  'save-unsettled': '最新の内容をまだ保存できていません。保存できてからお試しください。',
  'other-tab-open': 'このアプリがほかのタブやウィンドウでも開かれています。ほかを閉じてから、もう一度お試しください。',
  'storage-busy': 'いま音声データを処理しています。少し待ってからお試しください。',
  'gc-in-progress': 'いま音声データを処理しています。少し待ってからお試しください。',
  'locks-unavailable': 'お使いの環境では安全に整理する仕組みが使えないため、整理は行いません。音声データはそのまま残ります。',
  'unsupported-runtime': 'お使いの環境では安全に整理する仕組みが使えないため、整理は行いません。音声データはそのまま残ります。',
  'storage-fenced': 'データの消去中のため、整理は行いません。',
  'local-data-erase': 'データの消去中のため、整理は行いません。',
  'persistence-not-ready': '準備中です。少し待ってからお試しください。',
};

export function formatAudioStorageSize(bytes: number): string {
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
}

type Result = OrphanAudioGcPreview | OrphanAudioGcExecution | { status: 'rejected' };

function summary(count: number, bytes: number): string {
  return `${count} 件（合計 ${formatAudioStorageSize(bytes)}）`;
}

function message(result: Result): string {
  switch (result.status) {
    case 'ready':
      return result.candidates.length
        ? `使われていない音声が ${summary(result.candidates.length, result.totalBytes)}見つかりました。`
        : '使われていない音声はありませんでした。';
    case 'completed': {
      const skipped = result.skippedChecksums.length;
      return `${summary(result.deleted.length, result.freedBytes)}の音声データを消しました。` +
        (skipped ? `${skipped} 件は、調べたあとに使われ始めたため残しました。` : '');
    }
    case 'refused':
      return refusalMessages[result.reason];
    case 'failed':
      if (result.reason === 'snapshot-inspection-incomplete') {
        return '保存データの一部を読み取れなかったため、安全のため何も消しませんでした。音声データはすべて残っています。';
      }
      if (result.reason === 'asset-listing-failed') {
        return '音声データの一覧を読み取れなかったため、何も消しませんでした。';
      }
      return 'deleted' in result && result.deleted.length
        ? `途中で止めました。${summary(result.deleted.length, result.freedBytes)}は消しましたが、残りはそのままです。もう一度「調べる」からやり直せます。`
        : '途中で止めたため、何も消していません。もう一度「調べる」からやり直せます。';
    case 'rejected':
      return '予期しない問題が起きたため、整理を中止しました。';
  }
}

export function OrphanAudioCleanupSection({
  runtimeKind, preview = previewOrphanAudioGc, execute = executeOrphanAudioGc,
}: OrphanAudioCleanupSectionProps) {
  const titleId = useId();
  const [result, setResult] = useState<Result | null>(null);
  const [phase, setPhase] = useState<'idle' | 'previewing' | 'confirming' | 'executing'>('idle');
  const locked = useRef(false);
  const cancel = useRef<HTMLButtonElement>(null);
  const inspect = useRef<HTMLButtonElement>(null);
  const executing = phase === 'executing';
  const busy = executing || phase === 'previewing';
  const ready = result?.status === 'ready' ? result : null;
  const count = ready?.candidates.length ?? 0;

  useEffect(() => {
    if (phase === 'confirming') cancel.current?.focus();
  }, [phase]);

  useEffect(() => {
    if (result) inspect.current?.focus({ preventScroll: true });
  }, [result]);

  async function run(confirm: boolean) {
    if (locked.current || (confirm && (!ready || phase !== 'confirming'))) return;
    locked.current = true;
    setPhase(confirm ? 'executing' : 'previewing');
    try {
      setResult(confirm && ready
        ? await execute({ confirmedChecksums: ready.candidates.map(asset => asset.checksumSha256) })
        : await preview());
    } catch {
      setResult({ status: 'rejected' });
    } finally {
      setPhase('idle');
      locked.current = false;
    }
  }

  if (runtimeKind === 'native') {
    return <p className="project-menu__hint">このデスクトップ版では、この整理機能は使えません。音声データはそのまま安全に残ります。</p>;
  }

  return (
    <section className="local-data-erase" aria-labelledby={titleId} aria-busy={busy}>
      <h3 id={titleId}>使われていない音声データの整理</h3>
      <p>どの曲からも使われなくなった録音や読み込んだ音声が、このブラウザに残っていることがあります。ここで調べて消すと、空き容量が増えます。曲の内容は変わりません。</p>
      <div className="local-data-erase-dialog__actions">
        <button type="button" ref={inspect} disabled={busy} onClick={() => void run(false)}>
          使われていない音声を調べる
        </button>
      </div>
      {phase === 'previewing' ? <p role="status" aria-live="polite">調べています…</p> :
        result && (result.status === 'ready' || result.status === 'completed'
          ? <p role="status" aria-live="polite">{message(result)}</p>
          : <p role="alert">{message(result)}</p>)}
      {!busy && count > 0 && (
        <button type="button" className="local-data-erase__open" onClick={() => setPhase('confirming')}>
          この {count} 件を消す…
        </button>
      )}
      {ready && (phase === 'confirming' || executing) && (
        <Dialog title="使われていない音声を消しますか？" onClose={() => setPhase('idle')}
          closeDisabled={executing} busy={executing}>
          <div className="local-data-erase-dialog">
            <p>{summary(count, ready.totalBytes)}の音声データを、このブラウザから消します。</p>
            <strong>消した音声は元に戻せません。</strong>
            <p>保存した曲、自動バックアップ、「元に戻す」の履歴で使われている音声は消しません。</p>
            <p>このアプリをほかのタブやウィンドウでも開いている場合は、先にそちらを閉じてください。</p>
            {executing && <p role="status" aria-live="polite">消しています…</p>}
            <div className="local-data-erase-dialog__actions">
              <button type="button" data-modal-initial-focus ref={cancel} disabled={executing}
                onClick={() => setPhase('idle')}>キャンセル</button>
              <button type="button" className="local-data-erase-dialog__confirm" disabled={executing}
                onClick={() => void run(true)}>{count} 件を消す</button>
            </div>
          </div>
        </Dialog>
      )}
    </section>
  );
}
