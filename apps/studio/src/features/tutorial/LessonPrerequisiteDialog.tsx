import { useState } from 'react';
import type { PrerequisiteCheckResult } from '@cts/tutorial-engine';
import {
  fixPrerequisitesInCurrentProject, stopLesson, switchToPracticeProject,
} from '../../state/tutorialBridge';

export function LessonPrerequisiteDialog({ check }: { check: PrerequisiteCheckResult }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function startPractice() {
    setBusy(true);
    setError('');
    if (!await switchToPracticeProject()) {
      setError('練習用の曲に切り替えられませんでした。保存状態を確認してから、もう一度お試しください。');
    }
    setBusy(false);
  }

  return (
    <section className="lesson-help" role="alert" aria-label="レッスンの準備">
      <strong>この手順を始める前に</strong>
      <ul>
        {check.issues.map(({ message }, index) => <li key={index}>{message}</li>)}
      </ul>
      <p>練習用の曲に切り替える前に、今の曲を保存します。</p>
      <button type="button" className="lesson-help__primary" disabled={busy} onClick={startPractice}>
        {busy ? '保存して切り替えています…' : '練習用の曲で始める（おすすめ）'}
      </button>
      {check.canAutoFixInCurrentProject && (
        <button type="button" disabled={busy} onClick={() => {
          if (!fixPrerequisitesInCurrentProject()) setError('追加できませんでした。編集中の操作を終えてからお試しください。');
        }}>今の曲に足りない分を足す</button>
      )}
      {error && <p>{error}</p>}
      <button type="button" disabled={busy} onClick={stopLesson}>レッスンをやめる</button>
    </section>
  );
}
