import { useMemo } from 'react';
import { Dialog } from './Dialog';
import {
  KEYMAP,
  isMacPlatform,
  type ShortcutEntry,
  type ShortcutScope,
} from './keymap';
import './shortcutHelp.css';

type ShortcutHelpDialogProps = {
  onClose: () => void;
};

const SCOPE_SECTIONS: ReadonlyArray<{ scope: ShortcutScope; title: string }> = [
  { scope: 'global', title: '全体・再生・保存' },
  { scope: 'pianoRoll', title: 'ピアノロール編集' },
  { scope: 'stepInput', title: 'ステップ入力' },
  { scope: 'playing', title: 'PC鍵盤で弾く' },
];

const KEY_LABELS: Record<string, string> = {
  space: 'Space',
  delete: 'Delete',
  backspace: 'Backspace',
  enter: 'Enter',
  escape: 'Esc',
  arrowleft: '←',
  arrowright: '→',
  arrowup: '↑',
  arrowdown: '↓',
};

export function formatShortcutKeys(entry: ShortcutEntry, mac: boolean): string {
  const parts: string[] = [];
  for (const mod of entry.modifiers) {
    if (mod === 'modOrCtrl') {
      parts.push(mac ? 'Ctrl / Cmd' : 'Ctrl');
    } else if (mod === 'mod' || mod === 'ctrlOrMeta' || mod === 'ctrlOrMetaNoAlt') {
      parts.push(mac ? 'Cmd' : 'Ctrl');
    } else if (mod === 'shift') {
      parts.push('Shift');
    }
  }
  const keyLabel = KEY_LABELS[entry.key] ?? entry.key.toUpperCase();
  parts.push(keyLabel);
  return parts.join(' + ');
}

export function ShortcutHelpDialog({ onClose }: ShortcutHelpDialogProps) {
  const mac = useMemo(() => isMacPlatform(), []);

  const sections = useMemo(
    () =>
      SCOPE_SECTIONS.map(({ scope, title }) => {
        const raw = KEYMAP.filter((entry) => entry.scope === scope);
        // Collapse the 14 PC keyboard playNote entries into one readable row.
        const items: { keys: string; label: string }[] = [];
        let collapsedPlayNotes = false;
        for (const entry of raw) {
          if (entry.scope === 'playing' && entry.action === 'playNote') {
            if (!collapsedPlayNotes) {
              items.push({ keys: 'A〜L / W・E・T・Y・U', label: entry.labelJa });
              collapsedPlayNotes = true;
            }
            continue;
          }
          items.push({
            keys: formatShortcutKeys(entry, mac),
            label: entry.labelJa,
          });
        }
        return { scope, title, items };
      }),
    [mac],
  );

  return (
    <Dialog
      title="キーボードショートカット一覧"
      className="dialog--shortcuts"
      onClose={onClose}
    >
      <p className="shortcut-help__lead">
        主要操作はキーボードからも実行できます。いつでも <kbd>?</kbd> キーでこの一覧を開けます。
      </p>
      <div className="shortcut-help__sections">
        {sections.map((section) => (
          <section key={section.scope} className="shortcut-help__section">
            <h3 className="shortcut-help__heading">{section.title}</h3>
            <dl className="shortcut-help__list">
              {section.items.map((item) => (
                <div key={`${section.scope}-${item.keys}-${item.label}`} className="shortcut-help__row">
                  <dt className="shortcut-help__keys">
                    <kbd>{item.keys}</kbd>
                  </dt>
                  <dd className="shortcut-help__desc">{item.label}</dd>
                </div>
              ))}
            </dl>
          </section>
        ))}
      </div>
    </Dialog>
  );
}
